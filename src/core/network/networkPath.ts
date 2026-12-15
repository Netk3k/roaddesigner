import { createLocalProjection } from '../geometry/projection';
import type { LngLat } from '../types';

/**
 * Shortest route between two points along a set of road lines (e.g. the real
 * roads in view). Real roads are split into many OSM ways, so "remove this
 * section" must be able to follow a road across several of them.
 */
export interface PathLine {
  id: number;
  roadClass: string;
  line: LngLat[];
}

export interface PathEnd {
  point: LngLat;
  /** Way the point lies on. */
  id: number;
}

/** Part of the route that runs along one way, in route order. */
export interface PathGroup {
  id: number;
  points: LngLat[];
}

type XY = [number, number];
interface Edge { to: number; w: number; id: number }

const MERGE_M = 0.8;

export function routeAlongRoads(lines: PathLine[], start: PathEnd, end: PathEnd, classes?: Set<string>): PathGroup[] | null {
  const proj = createLocalProjection(start.point);
  const nodes: XY[] = [];
  const adj: Edge[][] = [];
  const grid = new Map<string, number[]>();
  const cellOf = (p: XY) => [Math.floor(p[0] / MERGE_M), Math.floor(p[1] / MERGE_M)];
  const nodeAt = (p: XY): number => {
    const [cx, cy] = cellOf(p);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const n of grid.get(`${cx + dx},${cy + dy}`) ?? []) {
        if (Math.hypot(nodes[n][0] - p[0], nodes[n][1] - p[1]) <= MERGE_M) return n;
      }
    }
    const id = nodes.length;
    nodes.push(p);
    adj.push([]);
    const k = `${cx},${cy}`;
    grid.set(k, [...(grid.get(k) ?? []), id]);
    return id;
  };
  const link = (a: number, b: number, id: number) => {
    if (a === b) return;
    const w = Math.hypot(nodes[a][0] - nodes[b][0], nodes[a][1] - nodes[b][1]);
    adj[a].push({ to: b, w, id });
    adj[b].push({ to: a, w, id });
  };

  // Where each end attaches: the nearest segment of its own way.
  const attach = (e: PathEnd) => {
    const p = proj.toLocal(e.point);
    let best: { line: number; seg: number; q: XY; d: number } | null = null;
    lines.forEach((l, li) => {
      if (l.id !== e.id) return;
      const xy = l.line.map(proj.toLocal);
      for (let i = 1; i < xy.length; i++) {
        const [a, b] = [xy[i - 1], xy[i]];
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const l2 = dx * dx + dy * dy || 1;
        const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
        const q: XY = [a[0] + dx * t, a[1] + dy * t];
        const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
        if (!best || d < best.d) best = { line: li, seg: i, q, d };
      }
    });
    return best as { line: number; seg: number; q: XY; d: number } | null;
  };
  const sAt = attach(start);
  const eAt = attach(end);
  if (!sAt || !eAt) return null;

  let S = -1, E = -1;
  lines.forEach((l, li) => {
    if (classes && !classes.has(l.roadClass) && l.id !== start.id && l.id !== end.id) return;
    const xy = l.line.map(proj.toLocal);
    let prev = nodeAt(xy[0]);
    for (let i = 1; i < xy.length; i++) {
      // Split the segment where an end point attaches.
      const cuts: { q: XY; which: 'S' | 'E' }[] = [];
      if (sAt.line === li && sAt.seg === i) cuts.push({ q: sAt.q, which: 'S' });
      if (eAt.line === li && eAt.seg === i) cuts.push({ q: eAt.q, which: 'E' });
      cuts.sort((a, b) => Math.hypot(a.q[0] - xy[i - 1][0], a.q[1] - xy[i - 1][1]) - Math.hypot(b.q[0] - xy[i - 1][0], b.q[1] - xy[i - 1][1]));
      for (const c of cuts) {
        const n = nodes.length;
        nodes.push(c.q);
        adj.push([]);
        link(prev, n, l.id);
        prev = n;
        if (c.which === 'S') S = n; else E = n;
      }
      const next = nodeAt(xy[i]);
      link(prev, next, l.id);
      prev = next;
    }
  });
  if (S < 0 || E < 0) return null;

  // Dijkstra (graphs here are a few thousand nodes at most).
  const dist = new Float64Array(nodes.length).fill(Infinity);
  const via: (Edge & { from: number } | null)[] = new Array(nodes.length).fill(null);
  const done = new Uint8Array(nodes.length);
  dist[S] = 0;
  const heap: [number, number][] = [[0, S]];
  const push = (d: number, n: number) => {
    heap.push([d, n]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = (): [number, number] => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  while (heap.length) {
    const [d, n] = pop();
    if (done[n]) continue;
    done[n] = 1;
    if (n === E) break;
    for (const e of adj[n]) {
      const nd = d + e.w;
      if (nd < dist[e.to]) {
        dist[e.to] = nd;
        via[e.to] = { ...e, from: n };
        push(nd, e.to);
      }
    }
  }
  if (!Number.isFinite(dist[E])) return null;

  const steps: { id: number; a: number; b: number }[] = [];
  for (let n = E; n !== S; n = via[n]!.from) steps.push({ id: via[n]!.id, a: via[n]!.from, b: n });
  steps.reverse();
  const groups: PathGroup[] = [];
  for (const s of steps) {
    const last = groups[groups.length - 1];
    if (last && last.id === s.id) last.points.push(proj.toLngLat(nodes[s.b]));
    else groups.push({ id: s.id, points: [proj.toLngLat(nodes[s.a]), proj.toLngLat(nodes[s.b])] });
  }
  return groups;
}
