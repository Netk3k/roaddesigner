import type { LngLat } from '../../core/types';
import type { RoadGraph, SimLink, XY } from '../network/types';

/**
 * Where trips start and end: the buildings on the map.
 *
 * Every building (OpenMapTiles `building` layer) is a place people drive to
 * and from, weighted by its floor area. Buildings in industrial, commercial
 * or retail areas, or next to shops, hospitals and the like, also take
 * deliveries: the only places vans and lorries go to (otherwise they are
 * through traffic). Each place belongs to the nearest road joined to the main
 * network (never an isolated piece of road).
 */
export interface PlacePoint {
  /** Local metres. */
  xy: XY;
  /** Trips it makes, relative (about 1 for a house). */
  w: number;
  /** Takes deliveries (vans, lorries). */
  goods: boolean;
}

/** Places summed per link (both directions of a two-way road share them). */
export interface LinkPlaces {
  links: number[];
  /** Per link (same order): trips can start here (1), end here (2), or both (3). */
  use: number[];
  /** Trips per link (same order). */
  w: number[];
  /** Of which delivery places. */
  goods: number[];
  /** Stretch of the link the places front onto (metres along it). */
  lo: number[];
  hi: number[];
  total: number;
  goodsTotal: number;
}

/** Furthest a building may be from its road, metres. */
const REACH = 70;
const CELL = 60;

/** Area (m²) and centroid of a ring in local metres. */
function ringShape(ring: XY[]): { area: number; c: XY } | null {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    a += f; cx += (ring[j][0] + ring[i][0]) * f; cy += (ring[j][1] + ring[i][1]) * f;
  }
  if (Math.abs(a) < 1e-6) return null;
  return { area: Math.abs(a / 2), c: [cx / (3 * a), cy / (3 * a)] };
}

function inside(p: XY, ring: XY[]): boolean {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) hit = !hit;
  }
  return hit;
}

/**
 * Places from building outlines, plus the areas and points that make a
 * building a delivery place (all lon/lat). Sheds and garages (under 15 m²)
 * are left out; buildings cut by a tile edge count once per piece, which
 * evens out.
 */
export function placePoints(
  buildings: LngLat[][], goodsAreas: LngLat[][], goodsPoints: LngLat[], toLocal: (p: LngLat) => XY,
): PlacePoint[] {
  const areas = goodsAreas.map((r) => {
    const xy = r.map(toLocal);
    const xs = xy.map((p) => p[0]), ys = xy.map((p) => p[1]);
    return { xy, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
  });
  const pts = goodsPoints.map(toLocal);
  const NEAR = 60;
  const ptGrid = new Map<string, XY[]>();
  for (const p of pts) {
    const k = `${Math.floor(p[0] / NEAR)},${Math.floor(p[1] / NEAR)}`;
    (ptGrid.get(k) ?? ptGrid.set(k, []).get(k)!).push(p);
  }
  const nearPoint = (c: XY) => {
    const gx = Math.floor(c[0] / NEAR), gy = Math.floor(c[1] / NEAR);
    for (let x = gx - 1; x <= gx + 1; x++) for (let y = gy - 1; y <= gy + 1; y++) {
      for (const p of ptGrid.get(`${x},${y}`) ?? []) if (Math.hypot(p[0] - c[0], p[1] - c[1]) < NEAR) return true;
    }
    return false;
  };
  const seen = new Set<string>();
  const out: PlacePoint[] = [];
  for (const ring of buildings) {
    const shape = ringShape(ring.map(toLocal));
    if (!shape || shape.area < 15) continue;
    const { c, area } = shape;
    const key = `${Math.round(c[0])},${Math.round(c[1])}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const goods = nearPoint(c) || areas.some((a) => c[0] >= a.box[0] && c[0] <= a.box[2] && c[1] >= a.box[1] && c[1] <= a.box[3] && inside(c, a.xy));
    out.push({ xy: c, w: Math.min(8, Math.max(0.4, area / 120)), goods });
  }
  return out;
}

/**
 * The largest strongly connected part of the network (links you can drive
 * from any one to any other), as a membership flag per link. Road ends count
 * as joined to the world outside (in at the end you went out at), so a
 * network without loops, such as a single crossroads, is still one piece.
 */
export function mainNetwork(graph: RoadGraph): Uint8Array {
  const { links, paths, nodes } = graph;
  const n = links.length;
  const next = links.map((l) => {
    const to = l.paths.map((p) => paths[p].to);
    return nodes[l.to].control === 'gateway' ? [...to, ...nodes[l.to].out] : to;
  });
  const index = new Int32Array(n).fill(-1), low = new Int32Array(n), onStack = new Uint8Array(n);
  const stack: number[] = [];
  const comp = new Int32Array(n).fill(-1);
  let counter = 0, comps = 0;
  const sizes: number[] = [];
  // Iterative Tarjan.
  for (let s = 0; s < n; s++) {
    if (index[s] >= 0) continue;
    const work: [number, number][] = [[s, 0]];
    index[s] = low[s] = counter++; stack.push(s); onStack[s] = 1;
    while (work.length) {
      const top = work[work.length - 1];
      const [v, i] = top;
      if (i < next[v].length) {
        top[1]++;
        const w = next[v][i];
        if (index[w] < 0) {
          index[w] = low[w] = counter++; stack.push(w); onStack[w] = 1;
          work.push([w, 0]);
        } else if (onStack[w]) low[v] = Math.min(low[v], index[w]);
        continue;
      }
      work.pop();
      if (work.length) { const u = work[work.length - 1][0]; low[u] = Math.min(low[u], low[v]); }
      if (low[v] === index[v]) {
        let size = 0, w: number;
        do { w = stack.pop()!; onStack[w] = 0; comp[w] = comps; size++; } while (w !== v);
        sizes.push(size); comps++;
      }
    }
  }
  let best = 0;
  for (let c = 1; c < comps; c++) if (sizes[c] > sizes[best]) best = c;
  return Uint8Array.from(comp, (c) => (c === best ? 1 : 0));
}

/**
 * Links joined to the main network by the roads themselves: 1 = you can drive
 * from it into the main network (somewhere to start), 2 = you can get to it
 * from the main network (somewhere to go), 3 = both. A cul-de-sac's way in is
 * 2, its way out 1; the way in from a road end is 1 and the way out to one 2;
 * a piece of road cut off from everything is 0.
 */
export function joinedToMain(graph: RoadGraph, main = mainNetwork(graph)): Uint8Array {
  const { links, paths } = graph;
  const out = new Uint8Array(links.length);
  const prev: number[][] = links.map(() => []);
  for (const p of paths) prev[p.to].push(p.from);
  // Forward from the main network: reachable (2); backward: can reach it (1).
  const walk = (bit: number, next: (l: number) => number[]) => {
    const stack = links.filter((l) => main[l.id]).map((l) => l.id);
    while (stack.length) {
      const l = stack.pop()!;
      for (const m of next(l)) if (!(out[m] & bit)) { out[m] |= bit; stack.push(m); }
    }
  };
  walk(2, (l) => links[l].paths.map((p) => paths[p].to));
  walk(1, (l) => prev[l]);
  return out;
}

/** Roads buildings front onto: not motorways, trunk roads, slip roads or roundabouts. */
function servesBuildings(l: SimLink): boolean {
  return !l.ring && !l.spec.ramp && l.spec.roadClass !== 'motorway' && l.spec.roadClass !== 'trunk';
}

/** Assign each place to the nearest road (on the main network) it fronts onto. */
export function assignPlaces(graph: RoadGraph, places: PlacePoint[], joined = joinedToMain(graph)): LinkPlaces {
  const { links } = graph;
  const grid = new Map<string, [number, number][]>();
  for (const l of links) {
    if (!joined[l.id] || !servesBuildings(l)) continue;
    for (let j = 1; j < l.line.length; j++) {
      const a = l.line[j - 1], b = l.line[j];
      const x0 = Math.floor((Math.min(a[0], b[0]) - REACH) / CELL), x1 = Math.floor((Math.max(a[0], b[0]) + REACH) / CELL);
      const y0 = Math.floor((Math.min(a[1], b[1]) - REACH) / CELL), y1 = Math.floor((Math.max(a[1], b[1]) + REACH) / CELL);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const k = `${x},${y}`;
        (grid.get(k) ?? grid.set(k, []).get(k)!).push([l.id, j]);
      }
    }
  }
  // The other direction of the same two-way road.
  const twin = new Int32Array(links.length).fill(-1);
  const byEdge = new Map<number, number[]>();
  for (const l of links) if (l.edge >= 0 && !l.ring) (byEdge.get(l.edge) ?? byEdge.set(l.edge, []).get(l.edge)!).push(l.id);
  for (const ids of byEdge.values()) if (ids.length === 2) { twin[ids[0]] = ids[1]; twin[ids[1]] = ids[0]; }

  const acc = new Map<number, { w: number; goods: number; lo: number; hi: number }>();
  const add = (link: number, along: number, w: number, goods: boolean) => {
    const L = links[link];
    const s = Math.min(Math.max(along, 4), Math.max(4, L.length - 4));
    const e = acc.get(link);
    if (e) { e.w += w; if (goods) e.goods += w; e.lo = Math.min(e.lo, s); e.hi = Math.max(e.hi, s); }
    else acc.set(link, { w, goods: goods ? w : 0, lo: s, hi: s });
  };
  for (const p of places) {
    let best: { link: number; d: number; along: number } | null = null;
    for (const [id, j] of grid.get(`${Math.floor(p.xy[0] / CELL)},${Math.floor(p.xy[1] / CELL)}`) ?? []) {
      const L = links[id];
      const a = L.line[j - 1], b = L.line[j];
      const dx = b[0] - a[0], dy = b[1] - a[1], len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.xy[0] - a[0]) * dx + (p.xy[1] - a[1]) * dy) / len2)) : 0;
      const d = Math.hypot(p.xy[0] - a[0] - t * dx, p.xy[1] - a[1] - t * dy);
      if (d <= REACH && (!best || d < best.d)) best = { link: id, d, along: L.cum[j - 1] + t * Math.sqrt(len2) };
    }
    if (!best) continue;
    const o = twin[best.link];
    if (o >= 0 && joined[o] && servesBuildings(links[o])) {
      add(best.link, best.along, p.w / 2, p.goods);
      add(o, links[o].length - best.along, p.w / 2, p.goods);
    } else add(best.link, best.along, p.w, p.goods);
  }
  const out: LinkPlaces = { links: [], use: [], w: [], goods: [], lo: [], hi: [], total: 0, goodsTotal: 0 };
  for (const [link, e] of acc) {
    out.links.push(link); out.use.push(joined[link]); out.w.push(e.w); out.goods.push(e.goods); out.lo.push(e.lo); out.hi.push(e.hi);
    out.total += e.w; out.goodsTotal += e.goods;
  }
  return out;
}
