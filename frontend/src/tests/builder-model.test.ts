import { describe, expect, it } from 'vitest';
import { EXAMPLES, check, evaluateGate, evaluateNodes, newNode, toPayload, wouldLoop, type BNode } from '../utils/builder-model';

const example = (name: string): BNode[] => EXAMPLES.find((e) => e.name === name)!.nodes;
const out = (nodes: BNode[], label: string, inputs: Record<string, 0 | 1>) => {
  const values = evaluateNodes(nodes, inputs);
  return values.get(nodes.find((n) => n.kind === 'output' && n.label === label)!.id);
};

describe('builder model', () => {
  it('evaluates n-input gates like the backend', () => {
    expect(evaluateGate('NAND', [1, 1, 1])).toBe(0);
    expect(evaluateGate('NAND', [1, 0, 1])).toBe(1);
    expect(evaluateGate('NOR', [0, 0, 0])).toBe(1);
    expect(evaluateGate('XOR', [1, 1, 1])).toBe(1);   // odd number of ones
    expect(evaluateGate('XNOR', [1, 1, 1])).toBe(0);
    expect(evaluateGate('NOT', [1])).toBe(0);
  });

  it('the full adder example adds', () => {
    const nodes = example('FULL ADDER');
    for (const a of [0, 1] as const) for (const b of [0, 1] as const) for (const c of [0, 1] as const) {
      const total = a + b + c;
      expect(out(nodes, 'SUM', { a, b, c })).toBe(total % 2);
      expect(out(nodes, 'COUT', { a, b, c })).toBe(total >= 2 ? 1 : 0);
    }
  });

  it('the half adder example has two outputs and no problems', () => {
    const nodes = example('HALF ADDER');
    expect(nodes.filter((n) => n.kind === 'output')).toHaveLength(2);
    expect(check(nodes)).toEqual([]);
  });

  it('refuses wires that would make a loop', () => {
    const nodes = example('FULL ADDER');
    expect(wouldLoop(nodes, 'o1', 'x1')).toBe(true);      // o1 depends on x1, so x1 cannot take o1 as input
    expect(wouldLoop(nodes, 'x1', 'o1')).toBe(false);
    expect(wouldLoop(nodes, 'a', 'a')).toBe(true);
  });

  it('reports unconnected ports, duplicate names and missing outputs', () => {
    const gate = newNode([], 'gate', { gate: 'AND' });
    expect(check([gate]).map((p) => p.message).join(' ')).toMatch(/at least one output/);
    expect(check([gate]).some((p) => p.badPorts.includes(`${gate.id}:0`))).toBe(true);
    const a = { ...newNode([], 'input'), id: 'i1' };
    const b = { ...newNode([a], 'input'), id: 'i2', label: 'a' };
    expect(check([a, b]).some((p) => /both called/.test(p.message))).toBe(true);
  });

  it('gives each new input the next free letter and each output its own name', () => {
    const a = newNode([], 'input');
    const b = newNode([a], 'input');
    expect([a.label, b.label]).toEqual(['a', 'b']);
    const o1 = newNode([], 'output');
    const o2 = newNode([o1], 'output');
    expect(o1.label).not.toBe(o2.label);
  });

  it('sends only what the server needs', () => {
    const payload = toPayload(example('HALF ADDER'));
    expect(payload[0]).toEqual({ id: 'a', kind: 'input', label: 'a', inputs: [] });
    expect(payload.find((n) => n.kind === 'gate')).toMatchObject({ gate: 'XOR', inputs: ['a', 'b'] });
  });
});
