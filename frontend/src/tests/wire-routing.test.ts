import { describe, expect, it } from 'vitest';
import { elbow, routeWires, tidy } from '../utils/wire-routing';

const verticalXs = (points: { x: number; y: number }[]) =>
  points.slice(0, -1).filter((p, i) => p.x === points[i + 1]!.x && p.y !== points[i + 1]!.y).map((p) => p.x);

describe('wire routing', () => {
  it('tidy removes duplicate and collinear points', () => {
    expect(tidy([{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 5, y: 0 }, { x: 10, y: 0 }])).toEqual([{ x: 0, y: 0 }, { x: 10, y: 0 }]);
  });

  it('puts overlapping vertical pieces of DIFFERENT signals on different lanes', () => {
    const a = elbow({ x: 0, y: 0 }, { x: 100, y: 100 }, 50);
    const b = elbow({ x: 0, y: 40 }, { x: 100, y: 140 }, 50);        // vertical pieces overlap on y 40..100
    const { wires } = routeWires([{ id: 'a', net: 'A', points: a }, { id: 'b', net: 'B', points: b }]);
    const xa = verticalXs(wires[0]!.points)[0]!;
    const xb = verticalXs(wires[1]!.points)[0]!;
    expect(Math.abs(xa - xb)).toBeGreaterThanOrEqual(8);
  });

  it('lets wires of the SAME signal share one trunk and draws a branch dot', () => {
    const a = elbow({ x: 0, y: 0 }, { x: 100, y: 100 }, 50);
    const b = elbow({ x: 0, y: 0 }, { x: 100, y: 200 }, 50);
    const { wires, dots } = routeWires([{ id: 'a', net: 'S', points: a }, { id: 'b', net: 'S', points: b }]);
    expect(verticalXs(wires[0]!.points)[0]).toBe(verticalXs(wires[1]!.points)[0]);
    expect(dots.length).toBeGreaterThan(0);
  });

  it('hops over a wire of another signal but not over its own', () => {
    const horizontal = [{ x: 0, y: 50 }, { x: 200, y: 50 }];
    const vertical = [{ x: 100, y: 0 }, { x: 100, y: 100 }];
    const different = routeWires([{ id: 'h', net: 'H', points: horizontal }, { id: 'v', net: 'V', points: vertical }]);
    expect(different.wires[0]!.d).toContain(' A ');
    expect(different.wires[1]!.d).not.toContain(' A ');
    const same = routeWires([{ id: 'h', net: 'X', points: horizontal }, { id: 'v', net: 'X', points: vertical }]);
    expect(same.wires[0]!.d).not.toContain(' A ');
  });

  it('keeps the port stubs where they are', () => {
    const a = elbow({ x: 0, y: 0 }, { x: 100, y: 100 }, 50);
    const b = elbow({ x: 0, y: 10 }, { x: 100, y: 110 }, 50);
    const { wires } = routeWires([{ id: 'a', net: 'A', points: a }, { id: 'b', net: 'B', points: b }]);
    expect(wires[0]!.points[0]).toEqual({ x: 0, y: 0 });
    expect(wires[0]!.points.at(-1)).toEqual({ x: 100, y: 100 });
    expect(wires[1]!.points[0]).toEqual({ x: 0, y: 10 });
    expect(wires[1]!.points.at(-1)).toEqual({ x: 100, y: 110 });
  });
});
