/**
 * Shortest-time routing over the road graph's links.
 *
 * A route is a list of link ids; consecutive links are joined by at least one
 * connector path at their shared node. Costs are free-flow travel times plus
 * small penalties for turning and for junction control, so drivers prefer
 * main roads and avoid needless turns, as real drivers do. The time on each
 * link can be replaced by what traffic actually takes (`setTimes`), so
 * drivers avoid queues; emergency routing (`routeAny`, `timesTo`) always
 * uses normal speeds, since blue lights get through.
 */
import type { RoadGraph } from '../network/types';

/** A move onto `link`: its cost is `pen` (the junction movement and penalties) plus the time on `link`. */
interface Edge { link: number; pen: number }

/** Shortest-time tree towards one destination: cost to reach it and the next link to take. */
interface Tree { dist: Float64Array; next: Int32Array }

/** At most this many destination trees are kept (each is two arrays over all links). */
const MAX_TREES = 64;

export class Router {
  /** Links that can be entered from each link, with the cost of entering and driving them. */
  private succ: Edge[][];
  /** The reverse: links each link can be entered from, with the same costs. */
  private pred: Edge[][];
  private closed = new Set<number>();
  /**
   * Trees are grown backwards from a destination, so one tree serves every
   * vehicle heading there, wherever it starts. Traffic heads for a limited
   * set of destinations, so a handful of trees covers a whole city.
   */
  private trees = new Map<number, Tree>();
  /** Time to drive each link at normal speeds (s). */
  readonly freeTime: Float64Array;
  /** Time each link takes now (s): normal speeds until `setTimes`. */
  private time: Float64Array;
  /** Goes up each time the link times change (routes planned before may no longer be best). */
  version = 0;

  constructor(private graph: RoadGraph, pathSpeed: (path: number) => number) {
    const { links, paths, nodes } = graph;
    this.freeTime = Float64Array.from(links, (B) => B.length / Math.max(1, B.speed));
    this.time = this.freeTime;
    this.succ = links.map((A) => {
      const best = new Map<number, number>();
      for (const pi of A.paths) {
        const p = paths[pi];
        const node = nodes[p.node];
        const B = links[p.to];
        let cost = p.length / Math.max(1, pathSpeed(pi));
        if (p.turn === 'right') cost += 6;
        else if (p.turn === 'left') cost += 2;
        if (node.control === 'signals') cost += 10;
        else if (A.yields) cost += 4;
        // Doubling back (a hairpin into a road that runs back alongside): only as a last resort.
        if (!A.ring && !B.ring && hairpin(A.line, B.line)) cost += 90;
        if (cost < (best.get(p.to) ?? Infinity)) best.set(p.to, cost);
      }
      return [...best].map(([link, pen]) => ({ link, pen }));
    });
    this.pred = links.map(() => []);
    this.succ.forEach((out, a) => { for (const { link, pen } of out) this.pred[link].push({ link: a, pen }); });
  }

  /** Use these link times (s, one per link) for routing from now on; cached routes are thrown away. */
  setTimes(times: Float64Array): void {
    this.time = times;
    this.trees.clear();
    this.version++;
  }

  /**
   * Time (s) to drive a route from the start of `route[i]` to its end,
   * with the current link times (`live`) or at normal speeds.
   */
  routeTime(route: number[], i = 0, live = true): number {
    const t = live ? this.time : this.freeTime;
    let sum = t[route[i]];
    for (let k = i; k + 1 < route.length; k++) {
      const b = route[k + 1];
      let pen = Infinity;
      for (const e of this.succ[route[k]]) if (e.link === b) { pen = e.pen; break; }
      sum += pen + t[b];
    }
    return sum;
  }

  /** Mark links closed (or open again); cached routes are thrown away. */
  setClosed(link: number, closed: boolean): void {
    if (closed) this.closed.add(link); else this.closed.delete(link);
    this.trees.clear();
  }
  isClosed(link: number): boolean { return this.closed.has(link); }
  get anyClosed(): boolean { return this.closed.size > 0; }

  private tree(to: number): Tree {
    const cached = this.trees.get(to);
    if (cached) {
      // Most recently used last, so the oldest is dropped first.
      this.trees.delete(to);
      this.trees.set(to, cached);
      return cached;
    }
    const n = this.graph.links.length;
    const dist = new Float64Array(n).fill(Infinity);
    const next = new Int32Array(n).fill(-1);
    const heap = new MinHeap();
    dist[to] = 0;
    heap.push(to, 0);
    while (heap.size) {
      const [b, d] = heap.pop();
      if (d > dist[b]) continue;
      // A closed link can't be entered, so nothing reaches the destination through it.
      if (this.closed.has(b)) continue;
      const tb = d + this.time[b];
      for (const { link: a, pen } of this.pred[b]) {
        const nd = tb + pen;
        if (nd < dist[a]) { dist[a] = nd; next[a] = b; heap.push(a, nd); }
      }
    }
    const t = { dist, next };
    if (this.trees.size >= MAX_TREES) this.trees.delete(this.trees.keys().next().value!);
    this.trees.set(to, t);
    return t;
  }

  /**
   * Travel times (s at normal speeds) from the end of every link to the end
   * of `to`, closures ignored (for emergency vehicles choosing where to set
   * off from). Not cached.
   */
  timesTo(to: number): Float64Array {
    const dist = new Float64Array(this.graph.links.length).fill(Infinity);
    const heap = new MinHeap();
    dist[to] = 0;
    heap.push(to, 0);
    while (heap.size) {
      const [b, d] = heap.pop();
      if (d > dist[b]) continue;
      const tb = d + this.freeTime[b];
      for (const { link: a, pen } of this.pred[b]) {
        const nd = tb + pen;
        if (nd < dist[a]) { dist[a] = nd; heap.push(a, nd); }
      }
    }
    return dist;
  }

  /** Travel time (s, current link times) from the end of `from` to the end of `to`, or Infinity. */
  cost(from: number, to: number): number { return from === to ? 0 : this.tree(to).dist[from]; }

  /**
   * Route for an emergency vehicle: closed roads don't stop it (it is going
   * to the incident that closed them). Not cached (rare). With `sameOk`
   * false a route from a link to itself goes round (the target is behind).
   */
  routeAny(from: number, to: number, sameOk = true): number[] | null {
    if (from === to && sameOk) return [from];
    const n = this.graph.links.length;
    const dist = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const heap = new MinHeap();
    const ff = this.freeTime;
    for (const { link, pen } of this.succ[from]) {
      const cost = pen + ff[link];
      if (cost < dist[link]) { dist[link] = cost; prev[link] = from; heap.push(link, cost); }
    }
    while (heap.size) {
      const [a, d] = heap.pop();
      if (d > dist[a]) continue;
      if (a === to) break;
      for (const { link: b, pen } of this.succ[a]) {
        const nd = d + pen + ff[b];
        if (nd < dist[b]) { dist[b] = nd; prev[b] = a; heap.push(b, nd); }
      }
    }
    if (!Number.isFinite(dist[to])) return null;
    const out = [to];
    for (let x = prev[to], guard = 0; guard < n; guard++) {
      out.push(x);
      if (x === from) break;
      x = prev[x];
      if (x < 0) return null;
    }
    return out.reverse();
  }

  /** Links from `from` to `to` inclusive, or null if `to` can't be reached. */
  route(from: number, to: number): number[] | null {
    if (from === to) return [from];
    if (this.closed.has(from)) return null;
    const { dist, next } = this.tree(to);
    if (!Number.isFinite(dist[from])) return null;
    const out: number[] = [from];
    for (let l = next[from]; l !== -1; l = next[l]) { out.push(l); if (l === to) break; }
    return out[out.length - 1] === to ? out : null;
  }
}

class MinHeap {
  private ids: number[] = [];
  private keys: number[] = [];
  get size(): number { return this.ids.length; }
  push(id: number, key: number): void {
    const { ids, keys } = this;
    let i = ids.length;
    ids.push(id); keys.push(key);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      ids[i] = ids[p]; keys[i] = keys[p];
      i = p;
    }
    ids[i] = id; keys[i] = key;
  }
  pop(): [number, number] {
    const { ids, keys } = this;
    const top: [number, number] = [ids[0], keys[0]];
    const id = ids.pop()!, key = keys.pop()!;
    const n = ids.length;
    if (n) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mk = key;
        if (l < n && keys[l] < mk) { m = l; mk = keys[l]; }
        if (r < n && keys[r] < mk) { m = r; mk = keys[r]; }
        if (m === i) break;
        ids[i] = ids[m]; keys[i] = keys[m];
        i = m;
      }
      ids[i] = id; keys[i] = key;
    }
    return top;
  }
}

/** Does the movement from the end of line a into line b turn back by more than ~135°? */
export function hairpin(a: [number, number][], b: [number, number][]): boolean {
  const a0 = a[a.length - 2], a1 = a[a.length - 1], b0 = b[0], b1 = b[1];
  const ax = a1[0] - a0[0], ay = a1[1] - a0[1], bx = b1[0] - b0[0], by = b1[1] - b0[1];
  const n = Math.hypot(ax, ay) * Math.hypot(bx, by);
  return n > 0 && (ax * bx + ay * by) / n < -0.7;
}
