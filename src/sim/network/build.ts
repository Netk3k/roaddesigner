import { createLocalProjection } from '../../core/geometry/projection';
import {
  add, cross, cumulative, densify, dist, dot, nearestOnLine, norm, offsetLine, perp, pointAt, scale, slice, sub,
} from '../../core/geometry/polyline';
import { isOverhead, isRoundabout, joinReach, junctionArms, type JunctionArm } from '../../core/network/junctionGeometry';
import { roadGeometry } from '../../core/network/roadGeometry';
import { profileAt, roadTapers, type RoadTapers } from '../../core/network/roadBlend';
import { baseLanes, ghostFraction, ghostSpan, laneLayout } from '../../core/network/laneLayout';
import { carriagewayWidth, reserveWidth } from '../../core/roadPresets';
import { DEFAULT_GREEN, turnKey, type DesignDocument, type Junction, type LaneChange, type LngLat, type Road } from '../../core/types';
import { carriagewayOffset, carriagewayOffsetBack, designSpec, halfWidth, lanesBack, MPH, osmSpec, priorityRank, reversedSpec } from './defaults';
import type { TileRoad } from './tiles';
import type { NodeControl, RoadGraph, RoadSpec, SimLink, SimNode, SimPath, SourceLine, Turn, XY } from './types';

/**
 * Builds the simulation road graph from real roads (vector-tile lines) and
 * the design document.
 *
 * 1. Every road becomes a centreline in local metres. One-way roads drawn
 *    against their direction are reversed so travel always runs along them.
 * 2. Connection points ("cuts") are found: OSM vertices shared by several
 *    lines (OSM roads that meet share a node; a bridge over a road doesn't),
 *    line ends, designed junctions (every road passing through one is cut
 *    there) and designed road ends that sit on another road.
 * 3. Lines are cut into edges between nodes; plain continuations are merged
 *    again so tile seams disappear.
 * 4. Each edge gives one link per direction of travel on its own
 *    carriageway (keep-left), stopping short of junctions; designed
 *    roundabouts become a clockwise ring of links.
 * 5. Lane-to-lane connector paths are made through every node, with the
 *    paths that cross or merge recorded as conflicts.
 */
export interface BuildInput {
  /** Projection origin (lon/lat), normally the centre of the area. */
  origin: LngLat;
  /** Simulated area, lon/lat [west, south, east, north]. Real roads are clipped to it. */
  bounds: [number, number, number, number];
  osmRoads: TileRoad[];
  doc: DesignDocument;
}

const KEY_RES = 20; // vertex keys at 5 cm
const ENDPOINT_JOIN_M = 0.75;

const vkey = (p: XY) => `${Math.round(p[0] * KEY_RES)},${Math.round(p[1] * KEY_RES)}`;

// ---- small geometry helpers ---------------------------------------------------------

function clipSegmentRect(a: XY, b: XY, r: [number, number, number, number]): [XY, XY] | null {
  let t0 = 0, t1 = 1;
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const checks: [number, number][] = [[-dx, a[0] - r[0]], [dx, r[2] - a[0]], [-dy, a[1] - r[1]], [dy, r[3] - a[1]]];
  for (const [p, q] of checks) {
    if (p === 0) { if (q < 0) return null; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return null; if (t > t0) t0 = t; } else { if (t < t0) return null; if (t < t1) t1 = t; }
  }
  return [[a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy]];
}

function clipToRect(line: XY[], r: [number, number, number, number]): XY[][] {
  const out: XY[][] = [];
  let cur: XY[] | null = null;
  for (let i = 1; i < line.length; i++) {
    const c = clipSegmentRect(line[i - 1], line[i], r);
    if (!c) { cur = null; continue; }
    if (cur && dist(cur[cur.length - 1], c[0]) < 1e-9) cur.push(c[1]);
    else { cur = [c[0], c[1]]; out.push(cur); }
  }
  return out;
}

function dedupe(line: XY[]): XY[] {
  const out: XY[] = [];
  for (const p of line) if (!out.length || dist(out[out.length - 1], p) > 0.01) out.push(p);
  return out;
}

const lineLen = (l: XY[]) => { const c = cumulative(l); return c[c.length - 1]; };

/** Signed turn angle from direction a to b, positive = left. */
const turnAngle = (a: XY, b: XY) => Math.atan2(cross(a, b), dot(a, b));

function endDir(line: XY[]): XY {
  const n = line.length;
  for (let i = n - 2; i >= 0; i--) if (dist(line[i], line[n - 1]) > 0.05) return norm(sub(line[n - 1], line[i]));
  return [1, 0];
}

function startDir(line: XY[]): XY {
  for (let i = 1; i < line.length; i++) if (dist(line[i], line[0]) > 0.05) return norm(sub(line[i], line[0]));
  return [1, 0];
}

function bezier(p0: XY, d0: XY, p1: XY, d1: XY): XY[] {
  const d = dist(p0, p1);
  if (d < 0.05) return [p0, p1];
  const k = d * 0.4;
  const c0 = add(p0, scale(d0, k)), c1 = sub(p1, scale(d1, k));
  const n = Math.max(4, Math.min(24, Math.ceil(d / 1.5)));
  const out: XY[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
    out.push([
      w[0] * p0[0] + w[1] * c0[0] + w[2] * c1[0] + w[3] * p1[0],
      w[0] * p0[1] + w[1] * c0[1] + w[2] * c1[1] + w[3] * p1[1],
    ]);
  }
  return out;
}

/** Whether segments ab and cd cross (strictly). */
function segmentsIntersect(a: XY, b: XY, c: XY, d: XY): boolean {
  // (cross(b − a, c − a) and so on, written out: this runs millions of times.)
  const bx = b[0] - a[0], by = b[1] - a[1], dx = d[0] - c[0], dy = d[1] - c[1];
  const d1 = bx * (c[1] - a[1]) - by * (c[0] - a[0]), d2 = bx * (d[1] - a[1]) - by * (d[0] - a[0]);
  if (!((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0))) return false;
  const d3 = dx * (a[1] - c[1]) - dy * (a[0] - c[0]), d4 = dx * (b[1] - c[1]) - dy * (b[0] - c[0]);
  return (d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0);
}

type Box = [number, number, number, number];
function boxOf(l: XY[], i0 = 0, i1 = l.length - 1): Box {
  const b: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = i0; i <= i1; i++) { const [x, y] = l[i]; if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y; }
  return b;
}
const apart = (a: Box, b: Box) => a[2] < b[0] || b[2] < a[0] || a[3] < b[1] || b[3] < a[1];

/** A line's bounding box, and its segments in runs of a few with their own boxes. */
interface LineBoxes { box: Box; runs: { box: Box; i0: number; i1: number }[] }
const RUN = 4;
function lineBoxes(l: XY[]): LineBoxes {
  const runs: LineBoxes['runs'] = [];
  for (let i0 = 0; i0 < l.length - 1; i0 += RUN) { const i1 = Math.min(l.length - 1, i0 + RUN); runs.push({ box: boxOf(l, i0, i1), i0, i1 }); }
  return { box: boxOf(l), runs };
}

/** Whether two lines cross: only segments in runs whose boxes overlap are tested. */
function linesCross(p: XY[], q: XY[], a = lineBoxes(p), b = lineBoxes(q)): boolean {
  if (apart(a.box, b.box)) return false;
  for (const ra of a.runs) {
    if (apart(ra.box, b.box)) continue;
    for (const rb of b.runs) {
      if (apart(ra.box, rb.box)) continue;
      for (let i = ra.i0 + 1; i <= ra.i1; i++) for (let j = rb.i0 + 1; j <= rb.i1; j++) if (segmentsIntersect(p[i - 1], p[i], q[j - 1], q[j])) return true;
    }
  }
  return false;
}

/** Lateral offset (left positive) of a lane from its link's centre line; lane 0 is the nearside (left) lane. */
export const laneOffset = (link: Pick<SimLink, 'lanes' | 'laneWidth'>, lane: number) => ((link.lanes - 1) / 2 - lane) * link.laneWidth;

/** Point and direction on a lane at a distance along its link. */
export function lanePoint(link: SimLink, lane: number, s: number): { point: XY; dir: XY } {
  const { point, dir } = pointAt(link.line, s, link.cum);
  return { point: add(point, scale(perp(dir), laneOffset(link, lane))), dir };
}

// ---- union-find over node keys -------------------------------------------------------

class Keys {
  private parent = new Map<string, string>();
  root(k: string): string {
    let r = k;
    while (this.parent.has(r) && this.parent.get(r) !== r) r = this.parent.get(r)!;
    let c = k;
    while (c !== r) { const n = this.parent.get(c) ?? r; this.parent.set(c, r); c = n; }
    return r;
  }
  union(a: string, b: string): void {
    const ra = this.root(a), rb = this.root(b);
    // Keep junction keys as roots so a junction node keeps its identity.
    if (ra !== rb) { if (rb.startsWith('J:')) this.parent.set(ra, rb); else this.parent.set(rb, ra); }
  }
}

interface Cut { s: number; key: string }
interface WorkLine extends SourceLine { cum: number[]; length: number; cuts: Cut[]; roadId?: string; startKey?: string; endKey?: string }

interface Edge {
  xy: XY[];
  spec: RoadSpec;
  a: string;
  b: string;
}

// ---- main ----------------------------------------------------------------------------------

export function buildRoadGraph(input: BuildInput): RoadGraph {
  const proj = createLocalProjection(input.origin);
  const [w, s, e, n] = input.bounds;
  const sw = proj.toLocal([w, s]), ne = proj.toLocal([e, n]);
  const rect: [number, number, number, number] = [sw[0], sw[1], ne[0], ne[1]];
  const doc = input.doc;

  // 1. Source lines ------------------------------------------------------------------------
  const lines: WorkLine[] = [];
  /** Bridge/tunnel stretches of the source roads, to tell each link where it is raised or sunk. */
  const structs: Structure[] = [];
  const addStructure = (xy: XY[], level: number, spec: RoadSpec) => {
    if (level && xy.length >= 2) structs.push({ xy: dedupe(xy), level, reach: halfWidth(spec) + 1.5 });
  };
  const brunnelLevel = (b: unknown) => (b === 'bridge' ? 1 : b === 'tunnel' ? -1 : 0);
  const addLine = (xy: XY[], spec: RoadSpec, roadId?: string, startKey?: string, endKey?: string) => {
    let pts = dedupe(xy);
    if (pts.length < 2) return;
    if (spec.oneway === -1) { pts = pts.slice().reverse(); spec = { ...spec, oneway: 1 }; }
    const cum = cumulative(pts);
    if (cum[cum.length - 1] < 0.5) return;
    lines.push({ xy: pts, spec, cum, length: cum[cum.length - 1], cuts: [], roadId, startKey, endKey });
  };
  const hidden = new Set(doc.osmEdits.map((ed) => String(ed.osmId)));
  for (const r of input.osmRoads) {
    if (hidden.has(r.id)) continue;
    const spec = osmSpec(r.props, r.id);
    if (!spec) continue;
    const level = brunnelLevel(r.props.brunnel);
    for (const l of r.lines) for (const piece of clipToRect(l.map(proj.toLocal), rect)) { addLine(piece, spec); addStructure(piece, level, spec); }
  }
  for (const ed of doc.osmEdits) {
    const spec = osmSpec({ ...ed.attributes }, String(ed.osmId));
    if (!spec) continue;
    const level = brunnelLevel(ed.attributes.brunnel);
    for (const l of ed.remaining) for (const piece of clipToRect(l.map(proj.toLocal), rect)) { addLine(piece, spec); addStructure(piece, level, spec); }
  }
  const osmCount = lines.length;
  /**
   * Designed dual carriageways that taper into another road: how far each
   * carriageway runs from the centreline at a distance along the road, as
   * drawn (the carriageways converge onto the other road's own lanes).
   */
  const tapered = new Map<string, { xy: XY[]; cum: number[]; offsetAt: (along: number, own: number) => number }>();
  const allTapers = doc.roads.length
    ? roadTapers(doc, new Map(doc.roads.map((r) => { const g = roadGeometry(r); return [r.id, { line: g.line, length: g.length }] as const; })))
    : new Map<string, RoadTapers>();
  for (const road of doc.roads) {
    const tp = allTapers.get(road.id);
    if (!road.properties.dual || !tp) continue;
    const g = roadGeometry(road, proj);
    tapered.set(road.id, {
      xy: g.xy, cum: g.cum,
      offsetAt: (along, own) => {
        const pr = profileAt(road, along, g.length, tp);
        if (!pr.taper || !pr.link) return own;
        const l = pr.link;
        // Where it meets: the other carriageways of a dual, or the lanes of a single road.
        const target = l.dual ? (l.reserve + (l.width - l.reserve) / 2) / 2 : l.width / 4;
        const t = 1 - pr.mix;
        return target + (own - target) * t;
      },
    });
  }
  /** Where a designed road's lanes change: the side the lane is gained or dropped on, each way. */
  const laneSides = new Map<string, { dir: XY; fwd?: LaneChange['side']; back?: LaneChange['side'] }>();
  for (const road of doc.roads) {
    const g = roadGeometry(road, proj);
    if (g.length < 1) continue;
    const sections = designSections(road, g.length, allTapers.get(road.id));
    if (sections.length === 1) addLine(g.xy, sections[0].spec, road.id);
    else {
      sections.forEach((sec, k) => {
        const startKey = k === 0 ? undefined : `S:${road.id}:${k}`;
        const endKey = k === sections.length - 1 ? undefined : `S:${road.id}:${k + 1}`;
        addLine(slice(g.xy, sec.from, sec.to, g.cum), sec.spec, road.id, startKey, endKey);
        if (k > 0) laneSides.set(`S:${road.id}:${k}`, { dir: pointAt(g.xy, sec.from, g.cum).dir, ...sec.change });
      });
    }
    const spec = sections[0].spec;
    for (const st of road.structures ?? []) {
      if (st.to - st.from > 0.5) addStructure(slice(g.xy, Math.max(0, st.from), Math.min(g.length, st.to), g.cum), st.kind === 'bridge' ? 1 : -1, spec);
    }
  }

  // 2. Cuts ----------------------------------------------------------------------------------
  const keys = new Keys();
  // OSM: shared vertices and ends.
  const vcount = new Map<string, number>();
  for (let i = 0; i < osmCount; i++) for (const p of lines[i].xy) { const k = vkey(p); vcount.set(k, (vcount.get(k) ?? 0) + 1); }
  for (let i = 0; i < osmCount; i++) {
    const L = lines[i];
    L.xy.forEach((p, j) => {
      if (j === 0 || j === L.xy.length - 1 || (vcount.get(vkey(p)) ?? 0) >= 2) L.cuts.push({ s: L.cum[j], key: vkey(p) });
    });
  }
  // OSM line ends a hair apart (tile edges) are the same point.
  {
    const ends: { p: XY; key: string }[] = [];
    for (let i = 0; i < osmCount; i++) { const L = lines[i]; ends.push({ p: L.xy[0], key: vkey(L.xy[0]) }, { p: L.xy[L.xy.length - 1], key: vkey(L.xy[L.xy.length - 1]) }); }
    const grid = new Map<string, number[]>();
    const cell = (p: XY) => `${Math.floor(p[0])},${Math.floor(p[1])}`;
    ends.forEach((en, i) => { const c = cell(en.p); grid.set(c, [...(grid.get(c) ?? []), i]); });
    ends.forEach((en) => {
      const [cx, cy] = [Math.floor(en.p[0]), Math.floor(en.p[1])];
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        for (const j of grid.get(`${cx + dx},${cy + dy}`) ?? []) if (dist(ends[j].p, en.p) <= ENDPOINT_JOIN_M) keys.union(en.key, ends[j].key);
      }
    });
  }
  // Designed roads: their ends.
  for (let i = osmCount; i < lines.length; i++) {
    const L = lines[i];
    L.cuts.push({ s: 0, key: L.startKey ?? `E:${L.roadId}:0` }, { s: L.length, key: L.endKey ?? `E:${L.roadId}:1` });
  }
  /** Add a cut to a line at distance s, reusing a cut already there. */
  const cutAt = (L: WorkLine, at: number, key: string) => {
    const near = L.cuts.find((c) => Math.abs(c.s - at) < 1.5);
    if (near) keys.union(near.key, key);
    else L.cuts.push({ s: at, key });
  };
  // Real roads made editable ("upgraded"): the real roads that met them at a
  // shared point (side roads, the rest of the way) still meet them there.
  {
    const ids = new Set(doc.roads.filter((r) => r.upgradedFrom !== undefined).map((r) => r.id));
    const up = lines.slice(osmCount).filter((L) => L.roadId && ids.has(L.roadId)).map((L) => {
      const box = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of L.xy) { box[0] = Math.min(box[0], x - 2); box[1] = Math.min(box[1], y - 2); box[2] = Math.max(box[2], x + 2); box[3] = Math.max(box[3], y + 2); }
      return { L, box };
    });
    if (up.length) {
      for (let i = 0; i < osmCount; i++) {
        const L = lines[i];
        L.xy.forEach((p, j) => {
          for (const { L: U, box } of up) {
            if (p[0] < box[0] || p[0] > box[2] || p[1] < box[1] || p[1] > box[3]) continue;
            const near = nearestOnLine(U.xy, p, U.cum);
            if (near.offset > 1) continue;
            const key = vkey(p);
            if (j > 0 && j < L.xy.length - 1) cutAt(L, L.cum[j], key);
            else keys.union(key, key);
            cutAt(U, near.along < 1 ? 0 : near.along > U.length - 1 ? U.length : near.along, key);
          }
        });
      }
    }
  }
  // OSM road ends that stop just short of (or on) another road with no shared vertex
  // (the tiles simplify some junction vertices away) join that road.
  {
    const CELL = 40;
    const grid = new Map<string, [number, number][]>();
    for (let i = 0; i < osmCount; i++) {
      const L = lines[i];
      for (let j = 1; j < L.xy.length; j++) {
        const a = L.xy[j - 1], b = L.xy[j];
        const x0 = Math.floor(Math.min(a[0], b[0]) / CELL), x1 = Math.floor(Math.max(a[0], b[0]) / CELL);
        const y0 = Math.floor(Math.min(a[1], b[1]) / CELL), y1 = Math.floor(Math.max(a[1], b[1]) / CELL);
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
          const k = `${x},${y}`;
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k)!.push([i, j]);
        }
      }
    }
    const SNAP = 1.5;
    for (let i = 0; i < osmCount; i++) {
      const L = lines[i];
      for (const end of [0, L.xy.length - 1]) {
        const P = L.xy[end];
        if ((vcount.get(vkey(P)) ?? 0) >= 2) continue;
        let best: { li: number; along: number; d: number } | null = null;
        for (const [li, j] of grid.get(`${Math.floor(P[0] / CELL)},${Math.floor(P[1] / CELL)}`) ?? []) {
          if (li === i) continue;
          const M = lines[li];
          const near = nearestOnLine([M.xy[j - 1], M.xy[j]], P);
          if (near.offset <= SNAP && (!best || near.offset < best.d)) best = { li, along: M.cum[j - 1] + near.along, d: near.offset };
        }
        if (best) cutAt(lines[best.li], best.along, vkey(P));
      }
    }
  }
  // Bounding boxes of the lines, so a point only measures its distance to the
  // lines it could be near (exactly the same result: a line whose box is
  // further than the tolerance can't be within it).
  const lineBox = lines.map((L) => {
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of L.xy) { if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y; }
    return b;
  });
  const outside = (i: number, P: XY, tol: number) => {
    const b = lineBox[i];
    return P[0] < b[0] - tol || P[0] > b[2] + tol || P[1] < b[1] - tol || P[1] > b[3] + tol;
  };
  // Designed junctions: every road through them connects there.
  const junctionByKey = new Map<string, Junction>();
  const armsOf = new Map<string, JunctionArm[]>();
  for (const j of doc.junctions) {
    const key = `J:${j.id}`;
    junctionByKey.set(key, j);
    keys.union(key, key);
    const P = proj.toLocal(j.position);
    const arms = junctionArms(j, doc.roads);
    armsOf.set(j.id, arms);
    const excludedOsm = j.osmArms.filter((a) => j.excludedArms.includes(a.id));
    // (Every road that runs across a roundabout joins it; an overhead one only
    // the designed roads that end at it, as its arms say.)
    const round = isRoundabout(j);
    const overhead = isOverhead(j);
    for (let li = 0; li < lines.length; li++) {
      const L = lines[li];
      if (overhead && !L.roadId) continue;
      const tol = round ? Math.max(3, joinReach(j, halfWidth(L.spec))) : Math.max(3, halfWidth(L.spec) * 0.75);
      if (outside(li, P, tol)) continue;
      const near = nearestOnLine(L.xy, P, L.cum);
      if (near.offset > tol) continue;
      if (L.roadId) {
        // A designed road whose arms here are all excluded passes by.
        if (!arms.some((a) => a.roadId === L.roadId)) continue;
      } else if (excludedOsm.length) {
        const dirs: XY[] = [];
        if (near.along < L.length - 1) dirs.push(pointAt(L.xy, near.along + 1, L.cum).dir);
        if (near.along > 1) dirs.push(scale(pointAt(L.xy, near.along - 1, L.cum).dir, -1));
        const isExcluded = (d: XY) => excludedOsm.some((a) => {
          const b = (a.bearing * Math.PI) / 180;
          return dot(d, [Math.sin(b), Math.cos(b)]) > Math.cos((25 * Math.PI) / 180);
        });
        if (dirs.length && dirs.every(isExcluded)) continue;
      }
      cutAt(L, near.along, key);
    }
  }
  // Designed road ends sitting on another road join it there.
  for (let i = osmCount; i < lines.length; i++) {
    const L = lines[i];
    for (const end of [0, 1] as const) {
      // (Where a road's lanes change it simply carries on.)
      if ((end === 0 ? L.startKey : L.endKey) !== undefined) continue;
      const endKey = `E:${L.roadId}:${end}`;
      if (keys.root(endKey).startsWith('J:')) continue;
      const P = end === 0 ? L.xy[0] : L.xy[L.xy.length - 1];
      let best: { L: WorkLine; along: number; d: number } | null = null;
      for (let mi = 0; mi < lines.length; mi++) {
        const M = lines[mi];
        if (M === L || (M.roadId && M.roadId === L.roadId)) continue;
        const tol = M.roadId ? halfWidth(M.spec) + 1 : Math.max(2, halfWidth(M.spec) * 0.75);
        if (outside(mi, P, tol)) continue;
        const near = nearestOnLine(M.xy, P, M.cum);
        if (near.offset <= tol && (!best || near.offset < best.d)) best = { L: M, along: near.along, d: near.offset };
      }
      if (!best) continue;
      const M = best.L;
      const at = best.along < 2 ? 0 : best.along > M.length - 2 ? M.length : best.along;
      cutAt(M, at, endKey);
    }
  }

  // 3. Edges ---------------------------------------------------------------------------------
  let edges: Edge[] = [];
  for (const L of lines) {
    const cuts = L.cuts.slice().sort((a, b) => a.s - b.s);
    const merged: Cut[] = [];
    for (const c of cuts) {
      const last = merged[merged.length - 1];
      if (last && c.s - last.s < 0.3) keys.union(last.key, c.key);
      else merged.push({ ...c });
    }
    for (let k = 1; k < merged.length; k++) {
      const a = merged[k - 1], b = merged[k];
      if (b.s - a.s < 0.3) continue;
      edges.push({ xy: slice(L.xy, a.s, b.s, L.cum), spec: L.spec, a: a.key, b: b.key });
    }
  }
  // A roundabout at ground level swallows the road junctions inside its ring
  // (a real junction it was placed over is often several map nodes a few
  // metres apart): their roads become arms of the ring, and the pieces of road
  // between them, inside the ring, go. (Left as nodes of their own, those
  // pieces became extra arms out of order round the ring, whose links then
  // ran almost all the way round over the others: traffic on them could not
  // see each other, and the roundabout locked up.)
  const rings = new Map<string, { P: XY; r: number }>();
  {
    // Edge ends by grid cell, so each ring only looks at those near it (in the
    // same order as the edges, so the keys join up exactly as they would).
    const CELL = 50;
    const ends = new Map<string, number[]>();
    edges.forEach((ed, i) => {
      for (const [e, p] of [[0, ed.xy[0]], [1, ed.xy[ed.xy.length - 1]]] as const) {
        const k = `${Math.floor(p[0] / CELL)},${Math.floor(p[1] / CELL)}`;
        const list = ends.get(k);
        if (list) list.push(i * 2 + e); else ends.set(k, [i * 2 + e]);
      }
    });
    for (const j of doc.junctions) {
      if (!isRoundabout(j) || isOverhead(j)) continue;
      const P = proj.toLocal(j.position), key = `J:${j.id}`, r = j.roundaboutRadius;
      rings.set(key, { P, r });
      const found: number[] = [];
      for (let x = Math.floor((P[0] - r) / CELL); x <= Math.floor((P[0] + r) / CELL); x++) {
        for (let y = Math.floor((P[1] - r) / CELL); y <= Math.floor((P[1] + r) / CELL); y++) found.push(...(ends.get(`${x},${y}`) ?? []));
      }
      found.sort((a, b) => a - b);
      for (const code of found) {
        const ed = edges[code >> 1];
        const [k, p] = code & 1 ? [ed.b, ed.xy[ed.xy.length - 1]] : [ed.a, ed.xy[0]];
        // (Never another designed junction: each keeps its own node.)
        if (Math.hypot(p[0] - P[0], p[1] - P[1]) < r && !keys.root(k).startsWith('J:')) keys.union(key, k);
      }
    }
  }
  for (const ed of edges) { ed.a = keys.root(ed.a); ed.b = keys.root(ed.b); }
  edges = edges.filter((ed) => {
    if (ed.a !== ed.b) return true;
    const ring = rings.get(ed.a);
    if (!ring) return lineLen(ed.xy) >= 2;
    // (A loop that leaves the ring and comes back is a road of its own.)
    return ed.xy.some((p) => Math.hypot(p[0] - ring.P[0], p[1] - ring.P[1]) > ring.r + 10);
  });
  edges = mergeContinuations(edges);

  // 4. Nodes ---------------------------------------------------------------------------------
  const nodeIndex = new Map<string, number>();
  const nodes: SimNode[] = [];
  const nodeEdges: { edge: number; atStart: boolean }[][] = [];
  const nodeOf = (key: string, xy: XY): number => {
    let id = nodeIndex.get(key);
    if (id === undefined) {
      id = nodes.length;
      nodeIndex.set(key, id);
      const j = junctionByKey.get(key);
      nodes.push({ id, xy: j ? proj.toLocal(j.position) : xy, control: 'none', radius: 0, in: [], out: [], junctionId: j?.id });
      nodeEdges.push([]);
    }
    return id;
  };
  const edgeNodes = edges.map((ed, i) => {
    const na = nodeOf(ed.a, ed.xy[0]);
    const nb = nodeOf(ed.b, ed.xy[ed.xy.length - 1]);
    nodeEdges[na].push({ edge: i, atStart: true });
    nodeEdges[nb].push({ edge: i, atStart: false });
    return [na, nb];
  });

  // Control and junction mouth radius.
  const trims = edges.map(() => [0, 0]);
  const junctionById = new Map(doc.junctions.map((x) => [x.id, x]));
  for (const nd of nodes) {
    const inc = nodeEdges[nd.id];
    const j = nd.junctionId ? junctionById.get(nd.junctionId) : undefined;
    const maxHalf = Math.max(0, ...inc.map((x) => halfWidth(edges[x.edge].spec)));
    let control: NodeControl;
    let radius: number;
    if (inc.length === 1) {
      control = 'gateway'; radius = 0;
      nd.boundary = nd.xy[0] - rect[0] < 3 || rect[2] - nd.xy[0] < 3 || nd.xy[1] - rect[1] < 3 || rect[3] - nd.xy[1] < 3;
    } else if (j && (j.control === 'roundabout' || j.control === 'mini-roundabout')) {
      control = 'roundabout'; radius = j.roundaboutRadius + 1.5;
    } else if (j?.control === 'signals') {
      control = 'signals'; radius = maxHalf + 2;
    } else if (inc.length === 2) {
      control = 'none';
      // Each way's carriageway on one side and the other, both taken in the same direction of travel (into the node, then out).
      const sp = [
        inc[0].atStart ? reversedSpec(edges[inc[0].edge].spec) : edges[inc[0].edge].spec,
        inc[1].atStart ? edges[inc[1].edge].spec : reversedSpec(edges[inc[1].edge].spec),
      ];
      const d = Math.max(Math.abs(carriagewayOffset(sp[0]) - carriagewayOffset(sp[1])), Math.abs(carriagewayOffsetBack(sp[0]) - carriagewayOffsetBack(sp[1])));
      radius = d > 0.3 ? 6 + 2 * d : 0;
      if (j) radius = Math.max(radius, maxHalf + 1);
    } else {
      control = 'priority'; radius = j ? maxHalf + 2 : maxHalf * 0.9;
    }
    nd.control = control;
    nd.radius = radius;
    for (const x of inc) trims[x.edge][x.atStart ? 0 : 1] = radius;
  }

  // 5. Links -----------------------------------------------------------------------------------
  const links: SimLink[] = [];
  const makeLink = (edge: number, from: number, to: number, line: XY[], spec: RoadSpec, lanes = spec.lanesPerDir): number => {
    const cum = cumulative(line);
    const id = links.length;
    links.push({
      id, edge, from, to, line, cum, length: cum[cum.length - 1], lanes, laneWidth: spec.laneWidth,
      speed: spec.speed, spec, paths: [], yields: false,
    });
    nodes[from].out.push(id);
    nodes[to].in.push(id);
    return id;
  };
  edges.forEach((ed, i) => {
    const L = lineLen(ed.xy);
    let [ta, tb] = trims[i];
    if (ta + tb > L * 0.8) { const k = (L * 0.8) / (ta + tb); ta *= k; tb *= k; }
    const c = slice(ed.xy, ta, L - tb);
    const [na, nb] = edgeNodes[i];
    const off = carriagewayOffset(ed.spec), offB = carriagewayOffsetBack(ed.spec);
    const T = ed.spec.source === 'design' && ed.spec.dual ? tapered.get(ed.spec.refId) : undefined;
    if (ed.spec.oneway === 1) makeLink(i, na, nb, ed.spec.offF ? offsetLine(c, ed.spec.offF) : c, ed.spec);
    else if (T) {
      // Tapering: the carriageways follow the drawn road in to where it meets the other road.
      const pts = densify(c, 4).points;
      const along = pts.map((p) => nearestOnLine(T.xy, p, T.cum).along);
      makeLink(i, na, nb, offsetLine(pts, along.map((a) => T.offsetAt(a, off))), ed.spec);
      makeLink(i, nb, na, offsetLine(pts, along.map((a) => -T.offsetAt(a, offB))).reverse(), ed.spec, lanesBack(ed.spec));
    } else {
      const f = makeLink(i, na, nb, off ? offsetLine(c, off) : c, ed.spec);
      const b = makeLink(i, nb, na, (offB ? offsetLine(c, -offB) : c.slice()).reverse(), ed.spec, lanesBack(ed.spec));
      if (ed.spec.pocketF) links[f].pocket = true;
      if (ed.spec.pocketB) links[b].pocket = true;
    }
  });

  // Designed roundabouts: replace the centre node by a ring (on a bridge when overhead).
  const raisedRing = new Set<number>();
  for (const nd of nodes.slice()) {
    if (nd.control !== 'roundabout' || !nd.junctionId) continue;
    const j = doc.junctions.find((x) => x.id === nd.junctionId)!;
    const first = links.length;
    buildRing(nd, j, nodes, links, makeLink);
    if (isOverhead(j)) for (let k = first; k < links.length; k++) if (links[k].ring) raisedRing.add(k);
  }

  // Designed slip roads are drawn to the centreline of a dual carriageway:
  // steer their ends onto the nearside edge of the carriageway they join or
  // leave, so traffic tapers into (or out of) lane 1 instead of crossing the
  // other lanes.
  const slipJoins = alignSlipsToCarriageways(nodes, links);

  // Real roundabouts (the tiles don't mark them): found by their shape.
  detectRoundabouts(nodes, links);

  const laneSideAt = new Map<number, { dir: XY; fwd?: LaneChange['side']; back?: LaneChange['side'] }>();
  for (const [key, info] of laneSides) { const id = nodeIndex.get(keys.root(key)); if (id !== undefined) laneSideAt.set(id, info); }

  // 6. Paths -------------------------------------------------------------------------------------
  const paths: SimPath[] = [];
  // Dual carriageways that run on through a node (a side road meets them with
  // no gap in the reserve). Where a dual road ends and another road carries on,
  // both carriageways join it.
  const dualEdgesAt = (nd: SimNode) => {
    const here = [...new Set([...nd.in, ...nd.out].map((l) => links[l].edge))].filter((ei) => ei >= 0);
    return here.filter((ei) => edges[ei].spec.dual && here.some((ej) => ej !== ei && edges[ej].spec.dual && edges[ej].spec.refId === edges[ei].spec.refId));
  };
  for (const nd of nodes) {
    if (nd.control === 'gateway') continue;
    const duals = nd.junctionId ? [] : dualEdgesAt(nd);
    // Movements banned at a designed priority / signal junction ("no right turn").
    const jn = nd.junctionId && (nd.control === 'priority' || nd.control === 'signals') ? doc.junctions.find((x) => x.id === nd.junctionId) : undefined;
    const banned = jn?.bannedTurns?.length ? new Set(jn.bannedTurns) : null;
    const arms = banned ? armsOf.get(jn!.id) ?? [] : [];
    for (const li of nd.in) {
      const A = links[li];
      const dIn = endDir(A.line);
      const fromArm = banned ? armAlong(arms, scale(dIn, -1)) : null;
      const outs = nd.out.filter((lo) => {
        const B = links[lo];
        if (B.edge === A.edge && B.edge >= 0) return false; // no U-turns
        if (fromArm) {
          const toArm = armAlong(arms, startDir(B.line));
          if (toArm && banned!.has(turnKey(fromArm.id, toArm.id))) return false;
        }
        const turnBy = Math.abs(turnAngle(dIn, startDir(B.line)));
        if (turnBy > (170 * Math.PI) / 180) return false;
        // No doubling back from one one-way road into another: where a road
        // splits into a V of two one-way branches (one each way), turning from
        // the incoming branch straight up the outgoing one is a U-turn.
        if (A.spec.oneway !== 0 && B.spec.oneway !== 0 && !A.ring && !B.ring && turnBy > (125 * Math.PI) / 180) return false;
        // Without a junction (no gap in the central reserve) traffic can't cross a dual carriageway's reserve.
        for (const ei of duals) {
          const axis = edgeAxisAt(edges[ei].xy, nd.xy);
          const side = (p: XY) => Math.sign(cross(axis, sub(p, nd.xy)));
          const sa = side(A.line[A.line.length - 1]), sb = side(B.line[Math.min(B.line.length - 1, 1)]);
          if (sa && sb && sa !== sb) return false;
        }
        return true;
      });
      // At a fork (a slip road leaving at a shallow angle) only the straightest
      // way on is "straight"; the others are left/right movements, so a
      // nearside slip is reached from the nearside lane only.
      const angles = outs.map((lo) => turnAngle(dIn, startDir(links[lo].line)));
      const straightest = angles.reduce((m, a, i) => (Math.abs(a) < Math.abs(angles[m]) ? i : m), 0);
      for (const [oi, lo] of outs.entries()) {
        const B = links[lo];
        const dOut = startDir(B.line);
        const ang = angles[oi];
        const shallow = Math.abs(ang) < (35 * Math.PI) / 180;
        let turn: Turn = outs.length === 1 || (shallow && (oi === straightest || Math.abs(ang - angles[straightest]) < (4 * Math.PI) / 180))
          ? 'straight'
          : (shallow ? ang > angles[straightest] : ang > 0) ? 'left' : 'right';
        // Roundabouts: going round is straight on, from every lane; joining and
        // leaving are left turns that can be made from any lane (UK lane
        // discipline: lanes follow on round, no lane changes on the circle).
        const ringMove = !!(A.ring || B.ring);
        if (ringMove) turn = A.ring && B.ring ? 'straight' : 'left';
        // Joining a road that another road carries straight on into (a slip
        // road merging, a road joining at a shallow angle): the joining traffic
        // goes into the lane on its own side, whatever the angle it arrives at.
        const joinSide = !ringMove && turn !== 'straight' && Math.abs(ang) < (65 * Math.PI) / 180 && nd.in.some((ci) => {
          if (ci === li) return false;
          return Math.abs(turnAngle(endDir(links[ci].line), dOut)) < (20 * Math.PI) / 180;
        }) ? (cross(dOut, sub(A.line[A.line.length - 1], B.line[0])) > 0 ? 'left' : 'right') : null;
        if (joinSide) turn = joinSide;
        // A road steered in beside the nearside lane (see alignSlipsToCarriageways)
        // merges into it, every lane of it: none cuts across the lanes beyond.
        const slipJoin = slipJoins.has(li) && B.spec.dual && B.spec.refId !== A.spec.refId;
        // Where a designed road gains or drops a lane: the lanes on the other side run straight on.
        const changeSide = turn === 'straight' && laneSideAt.has(nd.id) && A.spec.refId === B.spec.refId ? (() => {
          const info = laneSideAt.get(nd.id)!;
          return dot(dIn, info.dir) > 0 ? info.fwd : info.back;
        })() : undefined;
        const mapping = slipJoin ? joinMapping(A.lanes, B.lanes, 'left')
          : joinSide ? joinMapping(A.lanes, B.lanes, joinSide)
          : changeSide ? sidedMapping(A.lanes, B.lanes, changeSide)
          : laneMapping(A.lanes, B.lanes, ringMove ? 'straight' : turn, !!A.pocket);
        for (const [fromLane, toLane] of mapping) {
          const p0 = add(A.line[A.line.length - 1], scale(perp(dIn), laneOffset(A, fromLane)));
          const p1 = add(B.line[0], scale(perp(dOut), laneOffset(B, toLane)));
          const line = bezier(p0, dIn, p1, dOut);
          const cum = cumulative(line);
          const id = paths.length;
          paths.push({ id, node: nd.id, from: li, fromLane, to: lo, toLane, line, cum, length: cum[cum.length - 1], turn, conflicts: [] });
          A.paths.push(id);
        }
      }
    }
  }

  // Conflicts between paths that cross or merge into the same lane.
  const byNode = new Map<number, SimPath[]>();
  for (const p of paths) { const list = byNode.get(p.node); if (list) list.push(p); else byNode.set(p.node, [p]); }
  const pathBox = paths.map((p) => lineBoxes(p.line));
  const cross2 = (p: SimPath, q: SimPath) => linesCross(p.line, q.line, pathBox[p.id], pathBox[q.id]);
  for (const ps of byNode.values()) {
    for (let a = 0; a < ps.length; a++) for (let b = a + 1; b < ps.length; b++) {
      const p = ps[a], q = ps[b];
      // Movements from one lane group only conflict on a roundabout, where an
      // inner lane leaving crosses the outer lane going round.
      if (p.from === q.from && !(links[p.from].ring && p.fromLane !== q.fromLane && cross2(p, q))) continue;
      if ((p.to === q.to && p.toLane === q.toLane) || cross2(p, q)) { p.conflicts.push(q.id); q.conflicts.push(p.id); }
    }
  }

  // 7. Priorities and signal phases ------------------------------------------------------------
  for (const nd of nodes) {
    if (nd.control === 'priority') assignPriority(nd, links, paths);
    // Traffic joining a roundabout gives way to traffic already on it.
    if (nd.control === 'roundabout' && !nd.junctionId) for (const l of nd.in) links[l].yields = !links[l].ring;
    if (nd.control === 'signals') {
      const j = doc.junctions.find((x) => x.id === nd.junctionId);
      const timed = signalPhases(nd, links, j, j ? armsOf.get(j.id) ?? [] : []);
      nd.phases = timed.phases;
      nd.greens = timed.greens;
      nd.allRed = j?.signals?.allRed;
      // Which drawn signal head (junction arm) each approach shows on the map.
      if (j) for (const l of nd.in) {
        const arm = armAlong(armsOf.get(j.id) ?? [], scale(endDir(links[l].line), -1));
        if (arm) links[l].signalHead = `${j.id}|${arm.id}`;
      }
    }
  }

  // 8. Bridge and tunnel levels -----------------------------------------------------------------
  assignLevels(links, paths, structs);
  for (const k of raisedRing) links[k].levels = [0, links[k].length, 1];
  if (raisedRing.size) for (const P of paths) if (raisedRing.has(P.from) && raisedRing.has(P.to)) P.level = 1;

  return { origin: input.origin, bounds: rect, nodes, links, paths };
}

interface Structure { xy: XY[]; level: number; reach: number }

const LEVEL_STEP = 4;

/**
 * Marks where each link runs over a bridge or through a tunnel, by sampling it
 * every few metres against the bridge/tunnel stretches of the source roads:
 * a sample is raised when a structure runs alongside it (same direction,
 * within the road's half width), so a road passing underneath is not.
 */
function assignLevels(links: SimLink[], paths: SimPath[], structs: Structure[]): void {
  if (!structs.length) return;
  const CELL = 50;
  const grid = new Map<string, [number, number][]>();
  structs.forEach((st, i) => {
    for (let j = 1; j < st.xy.length; j++) {
      const a = st.xy[j - 1], b = st.xy[j];
      const x0 = Math.floor((Math.min(a[0], b[0]) - st.reach) / CELL), x1 = Math.floor((Math.max(a[0], b[0]) + st.reach) / CELL);
      const y0 = Math.floor((Math.min(a[1], b[1]) - st.reach) / CELL), y1 = Math.floor((Math.max(a[1], b[1]) + st.reach) / CELL);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const k = `${x},${y}`;
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k)!.push([i, j]);
      }
    }
  });
  const levelAt = (p: XY, dir: XY): number => {
    for (const [i, j] of grid.get(`${Math.floor(p[0] / CELL)},${Math.floor(p[1] / CELL)}`) ?? []) {
      const st = structs[i];
      const a = st.xy[j - 1], b = st.xy[j];
      const ab = sub(b, a);
      const len = Math.hypot(ab[0], ab[1]);
      if (len < 1e-6) continue;
      const u = scale(ab, 1 / len);
      if (Math.abs(dot(u, dir)) < 0.85) continue;
      const t = Math.max(0, Math.min(len, dot(sub(p, a), u)));
      if (dist(p, add(a, scale(u, t))) <= st.reach) return st.level;
    }
    return 0;
  };
  for (const L of links) {
    const n = Math.max(1, Math.ceil(L.length / LEVEL_STEP));
    const step = L.length / n;
    const out: number[] = [];
    let runStart = 0, runLevel = 0;
    for (let k = 0; k <= n; k++) {
      const s = Math.min(L.length, k * step);
      const { point, dir } = pointAt(L.line, s, L.cum);
      const lv = levelAt(point, dir);
      if (k === 0) { runLevel = lv; continue; }
      if (lv !== runLevel) {
        const edge = s - step / 2;
        if (runLevel) out.push(runStart, edge, runLevel);
        runStart = edge; runLevel = lv;
      }
    }
    if (runLevel) out.push(runStart, L.length, runLevel);
    if (out.length) L.levels = out;
  }
  for (const P of paths) {
    const end = linkLevel(links[P.from], links[P.from].length), start = linkLevel(links[P.to], 0);
    if (end && end === start) P.level = end;
  }
}

/** Bridge (1), tunnel (−1) or ground (0) at distance s along a link. */
export function linkLevel(L: SimLink, s: number): number {
  const lv = L.levels;
  if (!lv) return 0;
  for (let i = 0; i < lv.length; i += 3) if (s >= lv[i] - 0.01 && s <= lv[i + 1] + 0.01) return lv[i + 2];
  return 0;
}

function alignSlipsToCarriageways(nodes: SimNode[], links: SimLink[]): Set<number> {
  const joined = new Set<number>();
  const BLEND = 80;
  const reshape = (L: SimLink, target: XY, atEnd: boolean) => {
    const from = atEnd ? L.line[L.line.length - 1] : L.line[0];
    const shift = sub(target, from);
    if (Math.hypot(shift[0], shift[1]) < 0.3) return;
    const span = Math.min(BLEND, L.length * 0.6);
    L.line = L.line.map((p, i) => {
      const d = atEnd ? L.length - L.cum[i] : L.cum[i];
      if (d >= span) return p;
      const t = 1 - d / span;
      const w = t * t * (3 - 2 * t);
      return add(p, scale(shift, w));
    });
    L.cum = cumulative(L.line);
    L.length = L.cum[L.cum.length - 1];
  };
  /**
   * Beside the carriageway's nearside lane, level with where the slip ends
   * (or starts) now, at least 10 m short of (or past) the carriageway's own
   * end, so the movement between them is a gentle taper.
   */
  const nearside = (B: SimLink, atStart: boolean, slipEnd: XY, A: SimLink): XY => {
    const p = atStart ? B.line[0] : B.line[B.line.length - 1];
    const d = atStart ? startDir(B.line) : endDir(B.line);
    const along = dot(sub(slipEnd, p), d);
    const at = atStart ? Math.min(along, -10) : Math.max(along, 10);
    // (The slip's lanes just beyond the carriageway's nearside edge.)
    return add(add(p, scale(d, at)), scale(perp(d), laneOffset(B, 0) + (B.laneWidth + A.lanes * A.laneWidth) / 2));
  };
  // Slip roads, and any other road that runs into (or out of) a dual
  // carriageway at a shallow angle the way a slip road does (an A road
  // drawn to join a motorway): not another piece of the same road.
  const slipLike = (A: SimLink, B: SimLink, along: number) => A.spec.refId !== B.spec.refId
    && (A.spec.ramp ? !A.spec.dual && along > 0.5 : along > Math.cos((35 * Math.PI) / 180));
  for (const nd of nodes) {
    if (nd.junctionId || nd.control === 'gateway') continue;
    const isDual = (l: number) => links[l].spec.dual && links[l].spec.source === 'design' && !links[l].ring;
    for (const ai of nd.in) {
      const A = links[ai];
      if (A.spec.ramp && A.spec.dual) continue;
      const dA = endDir(A.line);
      // The carriageway it joins: on its own side, heading the same general way.
      const Bs = nd.out.filter((bo) => isDual(bo) && links[bo].edge !== A.edge && slipLike(A, links[bo], dot(dA, startDir(links[bo].line))));
      if (Bs.length !== 1) continue;
      const B = links[Bs[0]];
      if (!nd.in.some((ci) => isDual(ci) && links[ci].edge !== A.edge && links[ci].spec.refId === B.spec.refId && dot(endDir(links[ci].line), startDir(B.line)) > 0.9)) continue;
      reshape(A, nearside(B, true, A.line[A.line.length - 1], A), true);
      joined.add(A.id);
    }
    for (const ao of nd.out) {
      const A = links[ao];
      if (A.spec.ramp && A.spec.dual) continue;
      const dA = startDir(A.line);
      const Cs = nd.in.filter((ci) => isDual(ci) && links[ci].edge !== A.edge && slipLike(A, links[ci], dot(dA, endDir(links[ci].line))));
      if (Cs.length !== 1) continue;
      const C = links[Cs[0]];
      if (!nd.out.some((bo) => isDual(bo) && links[bo].edge !== A.edge && links[bo].spec.refId === C.spec.refId && dot(startDir(links[bo].line), endDir(C.line)) > 0.9)) continue;
      reshape(A, nearside(C, false, A.line[0], A), false);
    }
  }
  return joined;
}

/**
 * Real roundabouts. The vector tiles don't say which roads are roundabouts,
 * so they are found by shape: a short loop of one-way links that runs
 * clockwise (UK) and bends gently at every node, enclosing a roughly round
 * island. Its links are marked `ring` and the nodes where arms join become
 * 'roundabout' nodes (entering traffic gives way to traffic on the circle).
 * Square one-way blocks (sharp corners) and the long, thin loops of dual
 * carriageways don't qualify.
 */
export function detectRoundabouts(nodes: SimNode[], links: SimLink[]): number {
  const MAX_LEN = 700;
  const MAX_DEPTH = 16;
  const MAX_RIGHT = (80 * Math.PI) / 180, MAX_LEFT = (20 * Math.PI) / 180;
  const cand = (l: SimLink) => !l.ring && l.spec.oneway !== 0 && l.length < MAX_LEN;
  const done = new Set<number>();
  let found = 0;
  for (const start of links) {
    if (!cand(start) || done.has(start.id)) continue;
    const stack = [start.id];
    let budget = 3000;
    let loop: number[] | null = null;
    const dfs = (len: number): boolean => {
      if (--budget < 0) return false;
      const A = links[stack[stack.length - 1]];
      const dIn = endDir(A.line);
      for (const bo of nodes[A.to].out) {
        const B = links[bo];
        if (!cand(B)) continue;
        const ang = turnAngle(dIn, startDir(B.line));
        if (ang > MAX_LEFT || ang < -MAX_RIGHT) continue;
        if (bo === start.id) { loop = stack.slice(); return true; }
        if (done.has(bo) || stack.includes(bo) || stack.length >= MAX_DEPTH || len + B.length > MAX_LEN) continue;
        stack.push(bo);
        if (dfs(len + B.length)) return true;
        stack.pop();
      }
      return false;
    };
    dfs(start.length);
    done.add(start.id);
    const ring = loop as number[] | null;
    if (!ring) continue;
    // Shape: clockwise (negative area with y north), roughly round, not tiny.
    const pts = ring.flatMap((l) => links[l].line);
    let area = 0, perim = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      area += a[0] * b[1] - b[0] * a[1];
      perim += dist(a, b);
    }
    area /= 2;
    if (area > -60 || (4 * Math.PI * -area) / (perim * perim) < 0.3) continue;
    for (const l of ring) {
      links[l].ring = true;
      done.add(l);
      const nd = nodes[links[l].to];
      if (nd.in.length + nd.out.length > 2 && nd.control !== 'gateway') nd.control = 'roundabout';
    }
    found++;
  }
  return found;
}

/** Direction of a line near a point on it. */
function edgeAxisAt(line: XY[], p: XY): XY {
  const cum = cumulative(line);
  const near = nearestOnLine(line, p, cum);
  return pointAt(line, Math.min(near.along + 0.5, cum[cum.length - 1]), cum).dir;
}

/** Lane pairs for a movement; UK: left turns from the nearside lane, right turns from the offside lane. */
function laneMapping(nIn: number, nOut: number, turn: Turn, pocket = false): [number, number][] {
  if (turn === 'left') return [[0, 0]];
  if (turn === 'right') return [[nIn - 1, nOut - 1]];
  const out: [number, number][] = [];
  // (A right-turn lane only turns right.)
  for (let i = 0; i < (pocket ? nIn - 1 : nIn); i++) out.push([i, Math.min(i, nOut - 1)]);
  return out;
}

/**
 * Lane pairs where a lane is gained or dropped on one side (lane 0 is the
 * nearside one): the lanes on the other side carry straight on; a lane that
 * ends merges into its neighbour, and a new lane is also reached from the one
 * beside it.
 */
function sidedMapping(nIn: number, nOut: number, side: LaneChange['side']): [number, number][] {
  const out: [number, number][] = [];
  const k = side === 'nearside' ? nOut - nIn : 0;
  for (let i = 0; i < nIn; i++) out.push([i, Math.min(nOut - 1, Math.max(0, i + k))]);
  if (nOut > nIn) out.push(side === 'nearside' ? [0, 0] : [nIn - 1, nOut - 1]);
  return out;
}

/** Lane pairs for traffic joining a road from one side: every lane into the lane on that side. */
function joinMapping(nIn: number, nOut: number, side: 'left' | 'right'): [number, number][] {
  const to = side === 'left' ? 0 : nOut - 1;
  return Array.from({ length: nIn }, (_, i) => [i, to] as [number, number]);
}

/** Major approaches keep priority: the highest class that carries straight on; the rest give way. */
function assignPriority(nd: SimNode, links: SimLink[], paths: SimPath[]): void {
  const rank = (l: number) => priorityRank(links[l].spec);
  const top = Math.max(...nd.in.map(rank));
  const through = nd.in.filter((l) => rank(l) === top && links[l].paths.some((p) => paths[p].turn === 'straight' && rank(paths[p].to) >= top - 1));
  let major = through.length ? through : nd.in.filter((l) => rank(l) === top);
  // Where traffic merges (an arm joining a real roundabout, a road joining
  // another at an angle) the flow that carries straight on keeps priority.
  if (major.length > 1) {
    const bend = (l: number) => Math.min(...links[l].paths.map((p) => Math.abs(turnAngle(endDir(links[l].line), startDir(links[paths[p].to].line)))));
    const straight = major.filter((l) => bend(l) < (35 * Math.PI) / 180);
    const outs = new Set(major.flatMap((l) => links[l].paths.map((p) => paths[p].to)));
    if (straight.length && straight.length < major.length && outs.size <= 2) major = straight;
  }
  const majorSet = new Set(major);
  for (const l of nd.in) links[l].yields = !majorSet.has(l);
}

/** The arm of a junction that points most nearly along `d` (away from the junction), if any is close. */
function armAlong(arms: JunctionArm[], d: XY): JunctionArm | null {
  let best: JunctionArm | null = null, bestDot = 0.7;
  for (const a of arms) {
    const k = dot(a.dir, d);
    if (k > bestDot) { bestDot = k; best = a; }
  }
  return best;
}

/**
 * Signal phases and their green times. 'opposite' (the default): opposite
 * approaches run together; 'each': one approach at a time. A phase's green is
 * the longest set for the arms in it (18 s unless set).
 */
function signalPhases(nd: SimNode, links: SimLink[], j: Junction | undefined, arms: JunctionArm[]): { phases: number[][]; greens: number[] } {
  const dirs = nd.in.map((l) => ({ l, d: endDir(links[l].line) }));
  const armOf = new Map(nd.in.map((l) => [l, armAlong(arms, scale(endDir(links[l].line), -1))]));
  const each = j?.signals?.phasing === 'each';
  const used = new Set<number>();
  const phases: number[][] = [];
  for (const a of dirs) {
    if (used.has(a.l)) continue;
    used.add(a.l);
    const phase = [a.l];
    for (const b of dirs) {
      if (used.has(b.l)) continue;
      const together = each
        ? armOf.get(a.l) && armOf.get(b.l) === armOf.get(a.l)
        : dot(a.d, b.d) < -0.75;
      if (together) { phase.push(b.l); used.add(b.l); }
    }
    phases.push(phase);
  }
  const green = j?.signals?.green ?? {};
  const greens = phases.map((ph) => Math.max(...ph.map((l) => {
    const arm = armOf.get(l);
    return (arm && green[arm.id]) || DEFAULT_GREEN;
  })));
  return { phases, greens };
}

/**
 * A designed road cut where its lanes change (half-way along each taper):
 * each section with the lanes each way has there, and how far each way's
 * carriageway is from the centreline (a lane is gained or dropped at the
 * outer edge). A road whose lanes don't change is one section.
 */
function designSections(road: Road, length: number, tapers: RoadTapers | undefined): { from: number; to: number; spec: RoadSpec; change?: { fwd?: LaneChange['side']; back?: LaneChange['side'] } }[] {
  const p = road.properties;
  const spec = designSpec(p, road.id);
  const layout = laneLayout(road, tapers);
  // Ghost islands: the road is cut half-way along each taper (the lanes move
  // out), where each right-turn lane opens (one more lane that way) and at the
  // junction itself (where the turn lane ends).
  const ghosts = !p.dual && !p.oneway ? tapers?.ghosts ?? [] : [];
  const ghostMarks: { at: number; fwd?: LaneChange['side']; back?: LaneChange['side'] }[] = ghosts.flatMap((gh) => {
    const [g0, g5] = ghostSpan(gh);
    const m = gh.at - gh.mouth - gh.turn, n = gh.at + gh.mouth + gh.turn;
    return [
      { at: g0 + gh.taper / 2 }, gh.fwd ? { at: m, fwd: 'offside' as const } : { at: m },
      { at: gh.at }, gh.back ? { at: n, back: 'offside' as const } : { at: n }, { at: g5 - gh.taper / 2 },
    ];
  });
  const marks = [
    ...layout.fwd.zones.map((z) => ({ at: (z.from + z.to) / 2, fwd: z.change.side })),
    ...(layout.back?.zones ?? []).map((z) => ({ at: (z.from + z.to) / 2, back: z.change.side })),
    ...ghostMarks,
  ].filter((m) => m.at > 1 && m.at < length - 1).sort((a, b) => a.at - b.at);
  if (!marks.length) return [{ from: 0, to: length, spec }];
  const cuts: { at: number; fwd?: LaneChange['side']; back?: LaneChange['side'] }[] = [];
  for (const m of marks) {
    const last = cuts[cuts.length - 1];
    if (last && m.at - last.at < 2) Object.assign(last, 'fwd' in m && m.fwd ? { fwd: m.fwd } : {}, 'back' in m && m.back ? { back: m.back } : {});
    else cuts.push({ ...m });
  }
  const b0 = baseLanes(p);
  const lw = layout.lw;
  const W0 = carriagewayWidth(p);
  const bounds = [0, ...cuts.map((c) => c.at), length];
  return bounds.slice(1).map((to, k) => {
    const from = bounds[k];
    const mid = (from + to) / 2;
    const f = layout.fwd.whole(mid), b = layout.back ? layout.back.whole(mid) : 0;
    const eF = (f - layout.fwd.base) * lw, eB = layout.back ? (b - layout.back.base) * lw : 0;
    let sec: RoadSpec;
    if (p.dual) {
      const r = reserveWidth(p);
      sec = { ...spec, lanesPerDir: f, lanesBack: b, offF: (r + W0 + eF) / 2, offB: (r + W0 + eB) / 2, width: 2 * W0 + r + eF + eB };
    } else if (spec.oneway) {
      sec = { ...spec, lanesPerDir: f, offF: eF / 2, width: W0 + eF };
    } else {
      // Each way's lanes either side of the crown; a lane gained widens the road on that side.
      // A ghost island moves both ways out by half a lane, and its right-turn
      // lane (the offside lane of that way) takes the middle.
      const gh = ghosts.find((x) => ghostFraction(x, mid) > 0.5);
      const gz = gh ? lw : 0;
      const turnF = !!gh?.fwd && mid > gh.at - gh.mouth - gh.turn && mid < gh.at;
      const turnB = !!gh?.back && mid > gh.at && mid < gh.at + gh.mouth + gh.turn;
      const crown = ((b0.back - b0.fwd) * lw) / 2;
      const left = W0 / 2 + gz / 2 + eF, right = W0 / 2 + gz / 2 + eB;
      const innerF = crown + (turnF ? -gz / 2 : gz / 2), innerB = crown + (turnB ? gz / 2 : -gz / 2);
      sec = {
        ...spec, lanesPerDir: f + (turnF ? 1 : 0), lanesBack: b + (turnB ? 1 : 0),
        offF: (innerF + left) / 2, offB: (right - innerB) / 2, width: W0 + gz + eF + eB,
        ...(turnF ? { pocketF: true } : {}), ...(turnB ? { pocketB: true } : {}),
      };
    }
    return { from, to, spec: sec, ...(k > 0 ? { change: { fwd: cuts[k - 1].fwd, back: cuts[k - 1].back } } : {}) };
  });
}

/** Join edges that simply continue into each other (same attributes, no junction): one pass, incremental. */
function mergeContinuations(edges: Edge[]): Edge[] {
  const same = (a: RoadSpec, b: RoadSpec) =>
    a.source === b.source && a.roadClass === b.roadClass && a.ramp === b.ramp && a.oneway === b.oneway && a.dual === b.dual &&
    a.lanesPerDir === b.lanesPerDir && a.lanesBack === b.lanesBack && a.offF === b.offF && a.offB === b.offB &&
    a.width === b.width && a.reserve === b.reserve && a.speed === b.speed && !a.pocketF === !b.pocketF && !a.pocketB === !b.pocketB &&
    (a.source === 'osm' || a.refId === b.refId);
  const list = edges.slice();
  const alive = list.map(() => true);
  const at = new Map<string, Set<number>>();
  const attach = (i: number) => { for (const k of [list[i].a, list[i].b]) { if (!at.has(k)) at.set(k, new Set()); at.get(k)!.add(i); } };
  const detach = (i: number) => { for (const k of [list[i].a, list[i].b]) at.get(k)?.delete(i); };
  list.forEach((_, i) => attach(i));
  const rev = (ed: Edge): Edge => ({ ...ed, xy: ed.xy.slice().reverse(), a: ed.b, b: ed.a, spec: reversedSpec(ed.spec) });
  /** The edge oriented so that `key` is at its end 'a' or 'b' (two-way edges may flip). */
  const orient = (ed: Edge, key: string, end: 'a' | 'b'): Edge | null => {
    if (ed[end] === key) return ed;
    if (ed.spec.oneway === 0 && ed[end === 'a' ? 'b' : 'a'] === key) return rev(ed);
    return null;
  };
  for (const key of [...at.keys()]) {
    if (key.startsWith('J:')) continue;
    const inc = [...(at.get(key) ?? [])].filter((i) => alive[i]);
    if (inc.length !== 2) continue;
    const [i1, i2] = inc;
    if (!same(list[i1].spec, list[i2].spec)) continue;
    let e1 = orient(list[i1], key, 'b'), e2 = orient(list[i2], key, 'a');
    if (!e1 || !e2) { e1 = orient(list[i2], key, 'b'); e2 = orient(list[i1], key, 'a'); }
    if (!e1 || !e2 || e1.a === key || e2.b === key) continue;
    detach(i1); detach(i2);
    alive[i1] = alive[i2] = false;
    list.push({ xy: [...e1.xy, ...e2.xy.slice(1)], spec: e1.spec, a: e1.a, b: e2.b });
    alive.push(true);
    attach(list.length - 1);
  }
  return list.filter((_, i) => alive[i]);
}

/**
 * A designed roundabout: a clockwise (UK) ring of one-way links round the
 * island. Each arm leaves the ring at an exit node and joins it at an entry
 * node: keeping left, the arm's outgoing lanes are on the side traffic on the
 * ring reaches first, so the exit node is just before the arm and the entry
 * node just after it. Joining and leaving are then both smooth left turns
 * (one node on the arm's centre line made entering traffic swing right to
 * reach it, then left round the ring).
 */
function buildRing(
  centre: SimNode, j: Junction, nodes: SimNode[], links: SimLink[],
  makeLink: (edge: number, from: number, to: number, line: XY[], spec: RoadSpec) => number,
): void {
  const C = centre.xy;
  const mini = j.control === 'mini-roundabout';
  const R = j.roundaboutRadius;
  // (Mini roundabouts: traffic drives over the painted circle, round a little inside its edge.)
  const Rc = mini ? Math.max(3, R * 0.75) : Math.max(4, (R + j.islandRadius) / 2);
  const TAU = Math.PI * 2;
  const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
  const angleOf = (p: XY) => Math.atan2(p[1] - C[1], p[0] - C[0]);
  const armLinks = [...centre.in.map((l) => ({ l, incoming: true })), ...centre.out.map((l) => ({ l, incoming: false }))];
  // Group the arm links by edge: each edge is one arm.
  const arms = new Map<number, { angle: number; ins: number[]; outs: number[] }>();
  for (const { l, incoming } of armLinks) {
    const L = links[l];
    const a = arms.get(L.edge) ?? { angle: 0, ins: [], outs: [] };
    (incoming ? a.ins : a.outs).push(l);
    arms.set(L.edge, a);
  }
  for (const a of arms.values()) {
    // The arm's direction: between where its carriageways meet the roundabout.
    const ends = [...a.ins.map((l) => links[l].line[links[l].line.length - 1]), ...a.outs.map((l) => links[l].line[0])];
    let sx = 0, sy = 0;
    for (const p of ends) { const t = angleOf(p); sx += Math.cos(t); sy += Math.sin(t); }
    a.angle = Math.atan2(sy, sx);
  }
  const list = [...arms.values()].sort((a, b) => b.angle - a.angle); // clockwise
  if (list.length < 2) return;
  const spec0 = links[[...list[0].ins, ...list[0].outs][0]].spec;
  const ringSpec: RoadSpec = { ...spec0, oneway: 1, dual: false, ramp: false, lanesPerDir: 1, laneWidth: 4, speed: (mini ? 15 : 20) * MPH, width: 4 };

  // Where each arm's lanes meet the ring: how far round from the arm's angle
  // (radians, magnitudes), and how far to the side of the arm's line (m).
  const side = (ls: number[], end: boolean, a: number) => {
    let ang = 0, lat = 0;
    const u: XY = [Math.cos(a), Math.sin(a)];
    for (const l of ls) {
      const line = links[l].line, p = end ? line[line.length - 1] : line[0];
      ang += Math.abs(wrap(angleOf(p) - a));
      lat += Math.abs(cross(u, sub(p, C)));
    }
    return { ang: ang / ls.length, lat: lat / ls.length };
  };
  const minGap = Math.min(0.5, 2 / Rc); // at least ~2 m of ring between nodes
  const extra = Math.min(0.6, Math.max(0.15, 6 / Rc)); // join and leave this far round, for a smooth left turn
  // Least it can be: the node must lie at least as far to the side as the lane
  // (plus a little), or the vehicle would have to swing back the other way.
  const want = (ls: number[], end: boolean, a: number) => {
    if (!ls.length) return { base: 0, want: 0 };
    const { ang, lat } = side(ls, end, a);
    const base = Math.max(ang, Math.asin(Math.min(0.95, (lat + 0.2) / Rc)));
    return { base, want: Math.max(ang + extra, base) };
  };
  const exitW = list.map((a) => want(a.outs, false, a.angle));
  const entryW = list.map((a) => want(a.ins, true, a.angle));
  const exitOff = exitW.map((w) => w.want), entryOff = entryW.map((w) => w.want);
  list.forEach((a, k) => {
    const n = (k + 1) % list.length, b = list[n];
    // Room between this arm's entry and the next arm's exit (clockwise): what
    // the two take beyond their lanes is cut back to fit.
    let gap = a.angle - b.angle;
    while (gap <= 0) gap += TAU;
    const room = gap - entryW[k].base - exitW[n].base - minGap;
    const asked = (entryOff[k] - entryW[k].base) + (exitOff[n] - exitW[n].base);
    if (asked > room) {
      const f = Math.max(0, room) / asked;
      entryOff[k] = entryW[k].base + (entryOff[k] - entryW[k].base) * f;
      exitOff[n] = exitW[n].base + (exitOff[n] - exitW[n].base) * f;
    }
  });
  const ringNodes: number[] = [];
  const ringAngles: number[] = [];
  const addNode = (t: number) => {
    const id = nodes.length;
    nodes.push({ id, xy: [C[0] + Rc * Math.cos(t), C[1] + Rc * Math.sin(t)], control: 'roundabout', radius: 0, in: [], out: [], junctionId: j.id });
    ringNodes.push(id);
    ringAngles.push(t);
    return id;
  };
  list.forEach((a, k) => {
    let x = a.angle + exitOff[k];
    let e = a.angle - entryOff[k];
    if (a.outs.length && a.ins.length && x - e < minGap) { const m = (x + e) / 2; x = m + minGap / 2; e = m - minGap / 2; }
    // Re-attach the arm's links to their ring nodes.
    if (a.outs.length) {
      const id = addNode(x);
      for (const l of a.outs) { links[l].from = id; nodes[id].out.push(l); }
    }
    if (a.ins.length) {
      const id = addNode(e);
      for (const l of a.ins) { links[l].to = id; nodes[id].in.push(l); }
    }
  });
  centre.in = [];
  centre.out = [];
  centre.control = 'none';
  // Clockwise round the ring as the nodes actually lie, whatever the arms'
  // order: ring links never overlap each other.
  const order = ringNodes.map((_, k) => k);
  const from0 = (t: number) => { let d = ringAngles[0] - t; while (d < 0) d += TAU; while (d >= TAU) d -= TAU; return d; };
  order.sort((a, b) => from0(ringAngles[a]) - from0(ringAngles[b]));
  const sortedNodes = order.map((k) => ringNodes[k]), sortedAngles = order.map((k) => ringAngles[k]);
  ringNodes.splice(0, ringNodes.length, ...sortedNodes);
  ringAngles.splice(0, ringAngles.length, ...sortedAngles);
  ringNodes.forEach((n, k) => {
    const t0 = ringAngles[k];
    let t1 = ringAngles[(k + 1) % ringNodes.length];
    while (t1 >= t0) t1 -= TAU;
    while (t0 - t1 > TAU) t1 += TAU; // (never more than once round)
    const steps = Math.max(3, Math.ceil(((t0 - t1) * Rc) / 2));
    const arc: XY[] = [];
    for (let s = 0; s <= steps; s++) {
      const t = t0 + ((t1 - t0) * s) / steps;
      arc.push([C[0] + Rc * Math.cos(t), C[1] + Rc * Math.sin(t)]);
    }
    const id = makeLink(-1, n, ringNodes[(k + 1) % ringNodes.length], arc, ringSpec);
    links[id].ring = true;
  });
  // Entering traffic gives way to traffic already on the roundabout.
  for (const rn of ringNodes) for (const l of nodes[rn].in) links[l].yields = !links[l].ring;
}
