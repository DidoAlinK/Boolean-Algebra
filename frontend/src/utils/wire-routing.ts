/**
 * Draws wires so that two different signals never look like one.
 *
 * A wire is an orthogonal polyline (every piece is horizontal or vertical). Two things make circuits hard to read:
 *   1. two different wires running along the same line look like a single wire that splits ("deriving");
 *   2. two wires that cross look like they are connected.
 * So:
 *   - vertical pieces that would overlap are moved onto separate LANES (wires of the same net may share a lane,
 *     because one signal feeding several gates really is one wire that branches);
 *   - where a horizontal piece crosses a vertical piece of ANOTHER net, it hops over it with a small bump;
 *   - a dot is drawn only where a net really branches.
 */
export interface Pt { x: number; y: number }
export interface WireInput { id: string; net: string; points: Pt[] }
export interface RoutedWire { id: string; net: string; points: Pt[]; d: string }
export interface RouteResult { wires: RoutedWire[]; dots: Pt[] }
export interface RouteOptions { laneGap?: number; hopRadius?: number }

const EPS = 0.01;

/** Elbow from a to b: out along y of a, down/up at channelX, in along y of b. */
export function elbow(a: Pt, b: Pt, channelX: number): Pt[] {
  return [a, { x: channelX, y: a.y }, { x: channelX, y: b.y }, b];
}

/** Straight-through polyline helper: removes zero-length pieces and merges collinear neighbours. */
export function tidy(points: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < EPS && Math.abs(last.y - p.y) < EPS) continue;
    out.push({ ...p });
  }
  for (let i = 1; i < out.length - 1;) {
    const a = out[i - 1]!; const b = out[i]!; const c = out[i + 1]!;
    const sameX = Math.abs(a.x - b.x) < EPS && Math.abs(b.x - c.x) < EPS;
    const sameY = Math.abs(a.y - b.y) < EPS && Math.abs(b.y - c.y) < EPS;
    if (sameX || sameY) out.splice(i, 1); else i += 1;
  }
  return out;
}

interface Seg { wire: number; i: number; net: string; fixed: number; lo: number; hi: number }

function segments(wires: { net: string; points: Pt[] }[], vertical: boolean): Seg[] {
  const out: Seg[] = [];
  wires.forEach((wire, w) => {
    for (let i = 0; i < wire.points.length - 1; i += 1) {
      const a = wire.points[i]!; const b = wire.points[i + 1]!;
      const isVertical = Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) >= EPS;
      const isHorizontal = Math.abs(a.y - b.y) < EPS && Math.abs(a.x - b.x) >= EPS;
      if (vertical && isVertical) out.push({ wire: w, i, net: wire.net, fixed: a.x, lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y) });
      if (!vertical && isHorizontal) out.push({ wire: w, i, net: wire.net, fixed: a.y, lo: Math.min(a.x, b.x), hi: Math.max(a.x, b.x) });
    }
  });
  return out;
}

/** Moves overlapping vertical pieces of different nets onto their own lanes. Interior pieces only: the first and
 *  last piece of a wire are the stubs on the gate ports and must stay put. */
function separateLanes(wires: { net: string; points: Pt[] }[], laneGap: number): void {
  const vertical = segments(wires, true);
  const groups = new Map<number, Seg[]>();
  for (const seg of vertical) {
    const key = Math.round(seg.fixed / (laneGap * 4));          // pieces within a few lanes of each other compete
    const list = groups.get(key) ?? [];
    list.push(seg);
    groups.set(key, list);
  }
  for (const group of groups.values()) {
    // Cluster by exact-ish x first: only pieces that could visually merge need separate lanes.
    group.sort((p, q) => p.fixed - q.fixed || p.lo - q.lo);
    const clusters: Seg[][] = [];
    for (const seg of group) {
      const cluster = clusters.find((c) => c.some((o) => Math.abs(o.fixed - seg.fixed) < laneGap - EPS));
      if (cluster) cluster.push(seg); else clusters.push([seg]);
    }
    for (const cluster of clusters) {
      if (cluster.length < 2) continue;
      const base = cluster.reduce((sum, s) => sum + s.fixed, 0) / cluster.length;
      cluster.sort((p, q) => p.lo - q.lo || p.hi - q.hi);
      const lanes: Seg[][] = [];
      const laneOf = new Map<Seg, number>();
      for (const seg of cluster) {
        const overlaps = (o: Seg) => seg.lo < o.hi - EPS && o.lo < seg.hi - EPS;
        const free = (lane: Seg[]) => lane.every((o) => o.net === seg.net || !overlaps(o));
        // Prefer the lane that already carries this same net there (one signal, one trunk).
        let pick = lanes.findIndex((lane) => free(lane) && lane.some((o) => o.net === seg.net && overlaps(o)));
        if (pick < 0) pick = lanes.findIndex(free);
        if (pick < 0) { lanes.push([]); pick = lanes.length - 1; }
        lanes[pick]!.push(seg);
        laneOf.set(seg, pick);
      }
      if (lanes.length < 2) continue;
      for (const seg of cluster) {
        const lane = laneOf.get(seg)!;
        const x = base + (lane - (lanes.length - 1) / 2) * laneGap;
        const pts = wires[seg.wire]!.points;
        if (seg.i === 0 || seg.i + 1 === pts.length - 1) continue;   // never move a port stub
        pts[seg.i]!.x = x;
        pts[seg.i + 1]!.x = x;
      }
    }
  }
}

function onSegment(p: Pt, a: Pt, b: Pt): boolean {
  const inX = p.x >= Math.min(a.x, b.x) - EPS && p.x <= Math.max(a.x, b.x) + EPS;
  const inY = p.y >= Math.min(a.y, b.y) - EPS && p.y <= Math.max(a.y, b.y) + EPS;
  const collinear = Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) < 0.5;
  return inX && inY && collinear;
}

function onPolyline(p: Pt, points: Pt[]): boolean {
  for (let i = 0; i < points.length - 1; i += 1) if (onSegment(p, points[i]!, points[i + 1]!)) return true;
  return false;
}

/** Branch dots: a vertex where this wire leaves in a direction another wire of the same net does not follow. */
function junctions(wires: { net: string; points: Pt[] }[]): Pt[] {
  const dots = new Map<string, Pt>();
  wires.forEach((wire, w) => {
    for (let i = 1; i < wire.points.length - 1; i += 1) {
      const p = wire.points[i]!;
      const next = wire.points[i + 1]!;
      const dx = Math.sign(next.x - p.x); const dy = Math.sign(next.y - p.y);
      const probe = { x: p.x + dx * 2, y: p.y + dy * 2 };
      wires.forEach((other, o) => {
        if (o === w || other.net !== wire.net) return;
        if (onPolyline(p, other.points) && !onPolyline(probe, other.points)) {
          dots.set(`${Math.round(p.x)}:${Math.round(p.y)}`, { x: p.x, y: p.y });
        }
      });
    }
  });
  return [...dots.values()];
}

export function routeWires(inputs: WireInput[], options: RouteOptions = {}): RouteResult {
  const laneGap = options.laneGap ?? 8;
  const radius = options.hopRadius ?? 3.5;
  const wires = inputs.map((wire) => ({ id: wire.id, net: wire.net, points: tidy(wire.points) }));
  separateLanes(wires, laneGap);
  const clean = wires.map((wire) => ({ ...wire, points: tidy(wire.points) }));

  // Where does a horizontal piece cross a vertical piece of another net?
  const horizontals = segments(clean, false);
  const verticals = segments(clean, true);
  const hops = new Map<string, number[]>();                       // "wire:i" -> x positions to hop at
  for (const h of horizontals) {
    for (const v of verticals) {
      if (h.net === v.net) continue;
      const inside = v.fixed > h.lo + radius + 0.5 && v.fixed < h.hi - radius - 0.5
        && h.fixed > v.lo + 1 && h.fixed < v.hi - 1;
      if (!inside) continue;
      const key = `${h.wire}:${h.i}`;
      const list = hops.get(key) ?? [];
      list.push(v.fixed);
      hops.set(key, list);
    }
  }

  const routed: RoutedWire[] = clean.map((wire, w) => {
    const pts = wire.points;
    if (pts.length === 0) return { id: wire.id, net: wire.net, points: pts, d: '' };
    let d = `M ${pts[0]!.x} ${pts[0]!.y}`;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const a = pts[i]!; const b = pts[i + 1]!;
      const xs = (hops.get(`${w}:${i}`) ?? []).slice().sort((p, q) => (b.x >= a.x ? p - q : q - p));
      if (Math.abs(a.y - b.y) < EPS && xs.length) {
        const dir = b.x >= a.x ? 1 : -1;
        let lastEnd = -Infinity;
        for (const x of xs) {
          if (Math.abs(x - lastEnd) < radius * 2 + 1 && lastEnd !== -Infinity) {
            lastEnd = x;                                         // two crossings too close: one long hop
            d += ` A ${radius} ${radius} 0 0 ${dir > 0 ? 1 : 0} ${x + dir * radius} ${a.y}`;
            continue;
          }
          d += ` H ${x - dir * radius} A ${radius} ${radius} 0 0 ${dir > 0 ? 1 : 0} ${x + dir * radius} ${a.y}`;
          lastEnd = x;
        }
        d += ` H ${b.x}`;
      } else {
        d += Math.abs(a.y - b.y) < EPS ? ` H ${b.x}` : Math.abs(a.x - b.x) < EPS ? ` V ${b.y}` : ` L ${b.x} ${b.y}`;
      }
    }
    return { id: wire.id, net: wire.net, points: pts, d };
  });

  return { wires: routed, dots: junctions(clean) };
}
