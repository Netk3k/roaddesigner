import {
  add, cross, cumulative, densify, dist, dot, mergeIntervals, nearestOnLine, norm, offsetLineIdx, pointAt, scale, slice, sub,
  type Interval, type XY,
} from '../geometry/polyline';
import { carriagewayWidth, reserveWidth } from '../roadPresets';
import { baseLanes, ghostSpan, ghostWidth, laneLayout, lanesAcross, laneZoneSpans, type DirLanes, type Ghost } from './laneLayout';
import type { DesignDocument, LngLat, Road, StructureSpan } from '../types';
import { classRank, isRoundabout, junctionShapesLngLat, roadsNear, stopLineDistance } from './junctionGeometry';
import { profileAt, type RoadTapers } from './roadBlend';
import { roadGeometry } from './roadGeometry';

/**
 * UK longitudinal road markings on designed roads (Traffic Signs Manual
 * Chapter 5; TSRGD 2016 diagram numbers), built as true-scale geometry: lines
 * are offset from the centreline in metres and dashes are cut in metres, so
 * they are right at every zoom, follow tapers and sit on bridges.
 */

/** Mark and gap lengths (m) and line widths (m) of each marking. One table, to check and adjust. */
export const MARKING_SPEC = {
  /** Lane line, diag. 1005: up to 40 mph, and above. */
  lane: { slow: { mark: 1, gap: 5, width: 0.1 }, fast: { mark: 2, gap: 7, width: 0.15 } },
  /** Centre line, diag. 1008. */
  centre: { slow: { mark: 4, gap: 5, width: 0.1 }, fast: { mark: 4, gap: 5, width: 0.15 } },
  /** Warning line, diag. 1004: on the approach to junctions and hazards. */
  warning: { slow: { mark: 4, gap: 2, width: 0.1 }, fast: { mark: 6, gap: 3, width: 0.15 } },
  /** Edge line, diag. 1012.1 (solid); motorways a little wider. */
  edge: { slow: { width: 0.1 }, fast: { width: 0.15 }, motorway: { width: 0.2 } },
  /** Edge of the main carriageway across a side road's mouth, diag. 1010. */
  mouth: { mark: 1, gap: 1 },
  /**
   * Lane drop line (diag. 1005.1): wider, shorter dashes beside a lane that
   * ends or has just been added, over its taper and a lead-in (m).
   */
  laneDrop: { slow: { mark: 2, gap: 2, width: 0.2 }, fast: { mark: 2, gap: 2, width: 0.3 }, lead: { slow: 40, fast: 100 } },
  /** Length of warning line before a junction (m). */
  warnLength: { slow: 30, fast: 50 },
  /**
   * Where a road joins or leaves another (a slip road): the paved gore between
   * them, from where they touch out to `maxGap` metres apart (at most
   * `maxLength` long), bounded by solid lines and filled with chevrons
   * (diag. 1042, one-way slips: the point towards the traffic's direction) or
   * hatching (diag. 1040, stripes at 45°). Spacing along the gore and bar width (m).
   */
  gore: {
    maxGap: 5, maxLength: 200, minGap: 1,
    boundary: { slow: 0.15, fast: 0.2 },
    chevron: { slow: { spacing: 4, width: 0.4 }, fast: { spacing: 8, width: 0.6 } },
    hatch: { slow: { spacing: 3, width: 0.2 }, fast: { spacing: 5, width: 0.3 } },
  },
  /**
   * Lane arrows (diag. 1038 ahead, 1039 turn, combined 1037-style) in each
   * lane of an approach with two or more lanes: length, shaft and head (m),
   * how far before the stop or give-way line the first one's point is, and
   * the distances back to the repeats.
   */
  arrow: {
    slow: { length: 4, shaft: 0.2, headWidth: 0.9, headLength: 1, before: 2, repeats: [0, 18] },
    fast: { length: 6, shaft: 0.3, headWidth: 1.2, headLength: 1.4, before: 4, repeats: [0, 40] },
  },
} as const;

export type MarkingKind = 'edge' | 'lane' | 'centre' | 'warning' | 'mouth' | 'laneDrop' | 'gore' | 'chevron' | 'hatch' | 'arrow';

export interface MarkingLine {
  /** Local metres (the road's own projection). A closed ring when `area` is set. */
  xy: XY[];
  /** A painted shape (a lane arrow), filled, not a line. */
  area?: boolean;
  kind: MarkingKind;
  /** Line width, metres. */
  width: number;
  structure: StructureSpan['kind'] | null;
}

/**
 * Where a road's markings change at junctions (distances along the road):
 * `stop` none at all (inside a junction or a roundabout, and up to a give-way
 * or stop line); `left` / `right` the edge line on that side (of the drawing
 * direction) is broken across a side road; `inner` the edges beside a dual
 * carriageway's central reserve are broken where a road crosses it; `warn`
 * the centre line becomes a warning line.
 */
export interface MarkingZones {
  stop: Interval[];
  left: Interval[];
  right: Interval[];
  inner: Interval[];
  warn: Interval[];
  /** The road's end where it runs onto another road's surface: drawn beneath that road, so it stops at its edge. */
  under: Interval[];
  /** Gores where this road joins or leaves another one (see `Gore`). */
  gores: Gore[];
  /** Approaches to a junction, for lane arrows (see `ArrowSite`). */
  arrows: ArrowSite[];
}

/** An approach to a junction along a road: where its lane arrows point to, and the ways on. */
export interface ArrowSite {
  /** Traffic's direction along the road (drawing direction or against it). */
  dir: 'forward' | 'backward';
  /** Distance along the road of the stop or give-way line (or the junction's mouth). */
  line: number;
  left: boolean;
  ahead: boolean;
  right: boolean;
}

/**
 * The paved area between a road and the road it joins (or leaves) without a
 * junction, a slip road's nose: the two roads' facing edges, in this road's
 * local metres, from the tip (where they touch) to the wide end, a point a
 * metre or so apart along this road.
 */
export interface Gore {
  a: XY[];
  b: XY[];
  /** Traffic heads for the tip (joining) or away from it (leaving). */
  joining: boolean;
  /** Chevrons (a one-way slip) or hatching. */
  chevrons: boolean;
  /** The road it joins, for the paving's colour (this road's own when it joins a real road). */
  roadClass: string;
  colour: string;
}

const emptyZones = (): MarkingZones => ({ stop: [], left: [], right: [], inner: [], warn: [], under: [], gores: [], arrows: [] });

export const isFast = (road: Road) => {
  const p = road.properties;
  return (p.speedUnit === 'km/h' ? p.speedLimit / 1.609 : p.speedLimit) > 40;
};

/** Classes with edge lines (minor and service roads have none). */
const EDGED = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);

let zonesMemo: { roads: Road[]; junctions: DesignDocument['junctions']; zones: Map<string, MarkingZones> } | null = null;

/** Marking zones of every designed road from the junctions it passes through. */
export function markingZones(doc: Pick<DesignDocument, 'roads' | 'junctions'>): Map<string, MarkingZones> {
  if (zonesMemo && zonesMemo.roads === doc.roads && zonesMemo.junctions === doc.junctions) return zonesMemo.zones;
  const out = new Map<string, MarkingZones>();
  const byId = new Map(doc.roads.map((r) => [r.id, r]));
  for (const j of doc.junctions) {
    const { shapes } = junctionShapesLngLat(j, doc.roads);
    const arms = shapes.arms;
    if (!arms.length) continue;
    const top = Math.max(...arms.map((a) => classRank(a.roadClass)));
    const done = new Set<string>();
    for (const arm of arms) {
      if (!arm.roadId || done.has(arm.roadId)) continue;
      done.add(arm.roadId);
      const road = byId.get(arm.roadId);
      if (!road) continue;
      const g = roadGeometry(road);
      const c = nearestOnLine(g.xy, g.proj.toLocal(j.position), g.cum).along;
      const own = arms.filter((a) => a.roadId === road.id);
      const others = arms.filter((a) => a.roadId !== road.id);
      const z = out.get(road.id) ?? emptyZones();
      out.set(road.id, z);
      const warnLen = MARKING_SPEC.warnLength[isFast(road) ? 'fast' : 'slow'];
      const span = (arm: (typeof own)[number], from: number, to: number): Interval =>
        arm.id.endsWith(':f') ? [c + from, c + to] : [c - to, c - from];
      // Lane arrows on each approach: the ways on from it (less any banned turn).
      const banned = new Set(j.bannedTurns ?? []);
      for (const a of own) {
        if (!a.inbound) continue;
        const t: XY = [-a.dir[0], -a.dir[1]];
        const d = j.control === 'roundabout' ? j.roundaboutRadius + 0.5 : stopLineDistance(a, arms);
        const site: ArrowSite = {
          dir: a.id.endsWith(':f') ? 'backward' : 'forward',
          line: a.id.endsWith(':f') ? c + d : c - d, left: false, ahead: false, right: false,
        };
        for (const o of arms) {
          if (o === a || !o.outbound || banned.has(`${a.id}>${o.id}`)) continue;
          const ang = Math.atan2(cross(t, o.dir), dot(t, o.dir));
          if (Math.abs(ang) > (160 * Math.PI) / 180) continue;
          if (Math.abs(ang) < (35 * Math.PI) / 180) site.ahead = true;
          else if (ang > 0) site.left = true;
          else site.right = true;
        }
        if (site.left || site.ahead || site.right) z.arrows.push(site);
      }
      if (j.control === 'roundabout') {
        // The ring is drawn over the roads that run into it: markings end at its give-way line.
        const R = j.roundaboutRadius + 0.5;
        for (const a of own) { z.stop.push(span(a, 0, R)); z.warn.push(span(a, R, R + warnLen)); }
        continue;
      }
      const allControlled = j.control === 'signals' || isRoundabout(j);
      for (const a of own) {
        const controlled = allControlled || classRank(a.roadClass) < top;
        if (controlled) {
          const d = stopLineDistance(a, arms) + 0.2;
          z.stop.push(span(a, 0, d));
          z.warn.push(span(a, d, d + warnLen));
          continue;
        }
        // The major road carries on through: its edge is broken across each side road's mouth.
        const fwd = pointAt(g.xy, Math.min(Math.max(c, 0.01), g.length - 0.01), g.cum).dir;
        let reach = 0;
        for (const o of others) {
          const sin = Math.abs(cross(a.dir, o.dir));
          if (sin < 0.2) continue;
          const r = o.halfWidth / sin + 3;
          reach = Math.max(reach, r);
          // (Which side of the road the side road is on, in the drawing direction.)
          (cross(fwd, o.dir) > 0 ? z.left : z.right).push(span(a, 0, r));
          z.inner.push(span(a, 0, r));
        }
        if (reach > 0) z.warn.push(span(a, 0, reach + warnLen));
      }
    }
  }
  mergeZones(doc.roads, doc.junctions, out);
  for (const z of out.values()) {
    for (const k of ['stop', 'left', 'right', 'inner', 'warn', 'under'] as const) z[k] = mergeIntervals(z[k]);
  }
  zonesMemo = { roads: doc.roads, junctions: doc.junctions, zones: out };
  return out;
}

/**
 * Roads that end on another road without a junction (a slip road merging into
 * or leaving a carriageway, a side road drawn onto a main road): their own
 * markings stop where they run onto the other road, and the other road's edge
 * line is broken along the stretch they share.
 */
function mergeZones(roads: Road[], junctions: DesignDocument['junctions'], out: Map<string, MarkingZones>): void {
  const zonesOf = (id: string) => out.get(id) ?? (out.set(id, emptyZones()), out.get(id)!);
  // Junctions by grid cell (about 55 m), so each road end only looks at those close by.
  const CELL = 5e-4;
  const jCells = new Map<string, DesignDocument['junctions']>();
  for (const j of junctions) {
    const k = `${Math.floor(j.position[0] / CELL)},${Math.floor(j.position[1] / CELL)}`;
    const list = jCells.get(k);
    if (list) list.push(j); else jCells.set(k, [j]);
  }
  const junctionsNear = (p: LngLat) => {
    const x = Math.floor(p[0] / CELL), y = Math.floor(p[1] / CELL);
    const found: DesignDocument['junctions'] = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) found.push(...(jCells.get(`${x + dx},${y + dy}`) ?? []));
    return found;
  };
  for (const a of roads) {
    const ga = roadGeometry(a);
    if (ga.length < 2) continue;
    const halfA = a.properties.width / 2;
    for (const atEnd of [false, true]) {
      const endXY = atEnd ? ga.xy[ga.xy.length - 1] : ga.xy[0];
      const endLL = ga.proj.toLngLat(endXY);
      // (A junction there draws its own lines.)
      if (junctionsNear(endLL).some((j) => { const q = ga.proj.toLocal(j.position); return Math.hypot(q[0] - endXY[0], q[1] - endXY[1]) < 20; })) continue;
      const targets: { id: string | null; xy: XY[]; cum: number[]; length: number; half: number }[] = [];
      for (const b of roadsNear(endLL, roads, 30)) {
        if (b === a) continue;
        const gb = roadGeometry(b);
        // (Lines in this road's own frame, so one walk serves designed and real roads alike.)
        const xy = gb.xy.map((p) => ga.proj.toLocal(gb.proj.toLngLat(p)));
        targets.push({ id: b.id, xy, cum: cumulative(xy), length: gb.length, half: b.properties.width / 2 });
      }
      const real = a.joins?.[atEnd ? 'end' : 'start'];
      if (real && real.line.length >= 2) {
        const xy = real.line.map((p) => ga.proj.toLocal(p));
        const cum = cumulative(xy);
        // (A real road's line runs on past the join both ways.)
        targets.push({ id: null, xy, cum, length: cum[cum.length - 1], half: real.halfWidth });
      }
      for (const b of targets) {
        const halfB = b.half;
        const nEnd = nearestOnLine(b.xy, endXY, b.cum);
        if (nEnd.offset > halfB + 1 || (b.id && (nEnd.along < 1 || nEnd.along > b.length - 1))) continue;
        // Walk back along this road while it overlaps the other one.
        let s0 = atEnd ? ga.length : 0;
        let t0 = nEnd.along, t1 = nEnd.along, side = 0;
        for (let k = 0; k <= Math.min(400, ga.length); k += 1) {
          const s = atEnd ? ga.length - k : k;
          const p = pointAt(ga.xy, s, ga.cum).point;
          const n = nearestOnLine(b.xy, p, b.cum);
          if (n.offset >= halfB + halfA) break;
          s0 = s;
          t0 = Math.min(t0, n.along); t1 = Math.max(t1, n.along);
          const dir = pointAt(b.xy, Math.min(Math.max(n.along, 0.01), b.length - 0.01), b.cum).dir;
          side += cross(dir, [p[0] - n.point[0], p[1] - n.point[1]]);
        }
        const span: Interval = atEnd ? [s0, ga.length] : [0, s0];
        zonesOf(a.id).stop.push(span);
        zonesOf(a.id).under.push(span);
        const other = b.id ? roads.find((r) => r.id === b.id) : undefined;
        const gore = goreBetween(a, ga, atEnd, s0, b, halfA);
        if (gore) zonesOf(a.id).gores.push({ ...gore, roadClass: (other ?? a).properties.roadClass, colour: (other ?? a).properties.colour });
        if (b.id && t1 - t0 > 0.5 && side !== 0) zonesOf(b.id)[side > 0 ? 'left' : 'right'].push([t0, t1]);
      }
    }
  }
}

/**
 * The gore between road `a` and the road it runs onto (`b`, in a's frame):
 * walking away from where they touch (`s0`) while they are less than the
 * gore's width apart. Null where they part at once or never part far enough
 * to leave room for one (or `a` is on a bridge or in a tunnel there).
 */
function goreBetween(
  a: Road, ga: ReturnType<typeof roadGeometry>, atEnd: boolean, s0: number,
  b: { id: string | null; xy: XY[]; cum: number[]; length: number; half: number }, halfA: number,
): Omit<Gore, 'roadClass' | 'colour'> | null {
  if (a.properties.dual) return null;
  if (a.structures.some((st) => s0 >= st.from - 1 && s0 <= st.to + 1)) return null;
  const G = MARKING_SPEC.gore;
  const A: XY[] = [], B: XY[] = [];
  let first: XY | null = null, widest = 0;
  for (let k = 0; k <= G.maxLength; k++) {
    const s = atEnd ? s0 - k : s0 + k;
    if (s < 0 || s > ga.length) break;
    const p = pointAt(ga.xy, s, ga.cum).point;
    const n = nearestOnLine(b.xy, p, b.cum);
    if (b.id && (n.along < 0.5 || n.along > b.length - 0.5)) break;
    if (n.offset < 0.01) continue;
    const u = norm(sub(p, n.point));
    if (first && dot(u, first) < 0.5) break; // (it has crossed over)
    const gap = n.offset - halfA - b.half;
    if (gap < 0) continue;
    first ??= u;
    const pa = sub(p, scale(u, halfA)), pb = add(n.point, scale(u, b.half));
    if (!A.length) { const tip = scale(add(pa, pb), 0.5); A.push(tip); B.push(tip); }
    A.push(pa); B.push(pb);
    widest = Math.max(widest, gap);
    if (gap >= G.maxGap) break;
  }
  if (A.length < 4 || widest < G.minGap) return null;
  const p = a.properties;
  return { a: A, b: B, joining: atEnd, chevrons: !!(p.ramp || p.oneway) };
}

/** A gore's boundary lines and its chevrons or hatching (in the road's local metres). */
export function goreMarkings(g: Gore, fast: boolean): MarkingLine[] {
  const G = MARKING_SPEC.gore;
  const speed = fast ? 'fast' : 'slow';
  const out: MarkingLine[] = [];
  const bw = G.boundary[speed];
  out.push({ xy: g.a, kind: 'gore', width: bw, structure: null }, { xy: g.b, kind: 'gore', width: bw, structure: null });
  const n = g.a.length;
  // Distance from the tip along the middle of the gore, and the gore's width, at each sample.
  const mid = g.a.map((p, i) => scale(add(p, g.b[i]), 0.5));
  const along = cumulative(mid);
  const at = (d: number, side: XY[]): XY => {
    let i = 1;
    while (i < n - 1 && along[i] < d) i++;
    const t = Math.min(1, Math.max(0, (d - along[i - 1]) / Math.max(1e-6, along[i] - along[i - 1])));
    return add(side[i - 1], scale(sub(side[i], side[i - 1]), t));
  };
  const widthAt = (d: number) => dist(at(d, g.a), at(d, g.b));
  const end = along[n - 1];
  if (g.chevrons) {
    const c = G.chevron[speed];
    // Point in the direction of travel: towards the tip where traffic joins, away from it where it leaves.
    for (let d = c.spacing * 0.75; d < end; d += c.spacing) {
      const w = widthAt(d);
      if (w < 1) continue;
      const back = g.joining ? d + w / 2 : d - w / 2;
      if (back < 0 || back > end) continue;
      out.push({ xy: [at(back, g.a), at(d, mid), at(back, g.b)], kind: 'chevron', width: c.width, structure: null });
    }
  } else {
    const h = G.hatch[speed];
    for (let d = h.spacing * 0.5; d < end; d += h.spacing) {
      const w = widthAt(d);
      if (w < 0.6 || d + w > end) continue;
      out.push({ xy: [at(d, g.a), at(d + w, g.b)], kind: 'hatch', width: h.width, structure: null });
    }
  }
  return out;
}

// ---- interval helpers -----------------------------------------------------------------------------

export function minus(base: Interval[], cut: Interval[]): Interval[] {
  let out = base;
  for (const [c0, c1] of cut) {
    const next: Interval[] = [];
    for (const [a, b] of out) {
      if (c1 <= a || c0 >= b) { next.push([a, b]); continue; }
      if (c0 > a) next.push([a, c0]);
      if (c1 < b) next.push([c1, b]);
    }
    out = next;
  }
  return out.filter(([a, b]) => b - a > 0.05);
}

export function within(base: Interval[], keep: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const [a, b] of base) for (const [k0, k1] of keep) {
    const lo = Math.max(a, k0), hi = Math.min(b, k1);
    if (hi - lo > 0.05) out.push([lo, hi]);
  }
  return out;
}

// ---- markings of one road ---------------------------------------------------------------------------

/**
 * One direction of travel's half of a road's cross-section: the running lanes
 * between an inner edge (the crown of a two-way road, the reserve side of a
 * dual carriageway, the offside of a one-way road) and the outer (nearside)
 * edge, with a paved strip on each side. Lanes gained or dropped widen or
 * narrow it at the outer edge.
 */
export interface Half {
  dir: 'forward' | 'backward';
  lanes: DirLanes;
  /** +1: the half lies left of the centreline (drawing direction), -1: right. */
  sigma: 1 | -1;
  /** The road's own offset of its inner edge (strip included). */
  inner: number;
  /** Paved strip beside the lanes on the inner side, and on the outer side (hard shoulder or strip). */
  a: number;
  b: number;
  /** Carriageway of the profile it belongs to. */
  cw: number;
  /** Marking zones that break its outer and inner edge lines. */
  outerZone: 'left' | 'right';
  innerZone: 'left' | 'right' | 'inner' | null;
}

/** A road's cross-section: each direction's lanes and the paved strips beside them. */
export interface CrossSection {
  /** Width of one carriageway (or of the road), metres, where its lanes are its own. */
  W0: number;
  lw: number;
  halves: Half[];
  twoWay: boolean;
  prof: (s: number) => ReturnType<typeof profileAt>;
  /**
   * Signed offset from the centreline (+ left of the drawing direction), as
   * drawn, of a point `x` metres outwards from a half's inner edge (tapers
   * into the next road narrow the whole cross-section).
   */
  pos: (h: Half, x: number | ((s: number) => number)) => (s: number) => number;
  /** Distance from a half's inner edge to the outer edge of its running lanes. */
  running: (h: Half, s: number) => number;
}

export function crossSection(road: Road, tapers: RoadTapers | undefined): CrossSection {
  const p = road.properties;
  const L = roadGeometry(road).length;
  const W0 = carriagewayWidth(p);
  const layout = laneLayout(road, tapers);
  const base = baseLanes(p);
  const across = lanesAcross(p);
  const lw = layout.lw;
  const extra = Math.max(0, W0 - across * lw);
  // Dual carriageways and one-way roads (slip roads): a hard shoulder (or wider strip) on the
  // nearside, a narrow strip on the offside; two-way roads the same strip each side.
  const nearStrip = p.dual || p.oneway ? (extra >= 3 ? extra - 0.7 : extra / 2) : extra / 2;
  const offStrip = extra - nearStrip;
  const halves: Half[] = [];
  if (p.dual) {
    const r = reserveWidth(p);
    halves.push(
      { dir: 'forward', lanes: layout.fwd, sigma: 1, inner: r / 2, a: offStrip, b: nearStrip, cw: 0, outerZone: 'left', innerZone: 'inner' },
      { dir: 'backward', lanes: layout.back!, sigma: -1, inner: -r / 2, a: offStrip, b: nearStrip, cw: 1, outerZone: 'right', innerZone: 'inner' },
    );
  } else if (p.oneway) {
    halves.push({ dir: 'forward', lanes: layout.fwd, sigma: 1, inner: -W0 / 2, a: offStrip, b: nearStrip, cw: 0, outerZone: 'left', innerZone: 'right' });
  } else {
    // The crown sits between the two directions' lanes (off the centreline when they have different counts).
    const crown = ((base.back - base.fwd) * lw) / 2;
    halves.push(
      { dir: 'forward', lanes: layout.fwd, sigma: 1, inner: crown, a: 0, b: extra / 2, cw: 0, outerZone: 'left', innerZone: null },
      { dir: 'backward', lanes: layout.back!, sigma: -1, inner: crown, a: 0, b: extra / 2, cw: 0, outerZone: 'right', innerZone: null },
    );
  }
  const prof = (s: number) => profileAt(road, s, L, tapers);
  const twoWay = !p.dual && !p.oneway;
  // (A ghost island pushes each direction out by half its width.)
  const ghostHalf = (s: number) => (twoWay ? ghostWidth(road, tapers, s) / 2 : 0);
  const pos = (h: Half, x: number | ((s: number) => number)) => (s: number) => {
    const pr = prof(s);
    const o = pr.own[h.cw], d = pr.cw[h.cw];
    const y = h.inner + h.sigma * (ghostHalf(s) + (typeof x === 'number' ? x : x(s)));
    return d.offset + ((y - o.offset) * d.width) / o.width;
  };
  const running = (h: Half, s: number) => h.a + h.lanes.at(s) * lw;
  return { W0, lw, halves, twoWay, prof, pos, running };
}

interface Track {
  kind: 'edge' | 'lane' | 'centre' | 'laneDrop' | 'warning';
  /** Which edge zone breaks it (edges only). */
  side?: 'left' | 'right' | 'inner';
  /** Signed offset from the centreline (+ left of the drawing direction) at a distance along. */
  offsetAt: (s: number) => number;
  /** Where along the road it runs (the whole road when absent). */
  ivs?: Interval[];
}

/**
 * Lane lines of one direction of travel: between lane changes each line keeps
 * its place; over a taper the lanes on the side that does not change run
 * straight on, and the line beside the lane that is added or ends is a lane
 * drop line (also for a lead-in before a lane ends and after one is added).
 */
function laneTracks(cs: CrossSection, h: Half, L: number, lead: number): Track[] {
  const out: Track[] = [];
  const { lw } = cs;
  const zones = h.lanes.zones;
  const fwd = h.dir === 'forward';
  // Boundaries along the road, low s to high s.
  const cuts = [...new Set([0, L, ...zones.flatMap((z) => [z.from, z.to])])].filter((c) => c >= 0 && c <= L).sort((x, y) => x - y);
  // Lead-ins: [interval, divider index from the inner edge in the section beside it].
  const leads: { iv: Interval; j: number }[] = [];
  for (const z of zones) {
    const m = Math.min(z.n0, z.n1);
    const j = z.change.side === 'nearside' ? m : 1;
    // Before a drop (in the direction of travel), after a gain.
    const before = z.n1 < z.n0;
    const iv: Interval = before === fwd ? [z.from - lead, z.from] : [z.to, z.to + lead];
    leads.push({ iv, j });
  }
  for (let k = 1; k < cuts.length; k++) {
    const u = cuts[k - 1], v = cuts[k];
    if (v - u < 0.05) continue;
    const mid = (u + v) / 2;
    const z = zones.find((x) => mid > x.from && mid < x.to);
    if (z) {
      const m = Math.min(z.n0, z.n1);
      const near = z.change.side === 'nearside';
      // Nearside: lines keep their distance from the inner edge; offside: from the outer one.
      const x = (j: number) => (near ? h.a + j * lw : (s: number) => cs.running(h, s) - j * lw);
      for (let j = 1; j < m; j++) out.push({ kind: 'lane', offsetAt: cs.pos(h, x(j)), ivs: [[u, v]] });
      out.push({ kind: 'laneDrop', offsetAt: cs.pos(h, near ? x(m) : x(m)), ivs: [[u, v]] });
      continue;
    }
    const n = Math.round(h.lanes.at(mid));
    for (let j = 1; j < n; j++) {
      const special = leads.filter((l) => l.j === j && l.iv[1] > u && l.iv[0] < v).map((l) => [Math.max(u, l.iv[0]), Math.min(v, l.iv[1])] as Interval);
      const plain = minus([[u, v]], special);
      const off = cs.pos(h, h.a + j * lw);
      if (plain.length) out.push({ kind: 'lane', offsetAt: off, ivs: plain });
      if (special.length) out.push({ kind: 'laneDrop', offsetAt: off, ivs: special });
    }
  }
  return out;
}

/** Ways on from each lane (0 = nearside) of an approach with `n` lanes, as the traffic simulation drives them. */
export function laneMoves(n: number, site: Pick<ArrowSite, 'left' | 'ahead' | 'right'>): { left: boolean; ahead: boolean; right: boolean }[] {
  return Array.from({ length: n }, (_, i) => ({ left: i === 0 && site.left, ahead: site.ahead, right: i === n - 1 && site.right }));
}

/**
 * One lane arrow as filled rings, in its own frame (u along the lane from the
 * tail, v to the left; metres): a straight shaft and head ahead, a short bent
 * arm and head to either side for a turn.
 */
export function arrowRings(m: { left: boolean; ahead: boolean; right: boolean }, A: { length: number; shaft: number; headWidth: number; headLength: number }): XY[][] {
  const rings: XY[][] = [];
  const rect = (p: XY, q: XY, w: number): XY[] => {
    const e = norm(sub(q, p)), n: XY = [-e[1] * (w / 2), e[0] * (w / 2)];
    return [add(p, n), add(q, n), sub(q, n), sub(p, n), add(p, n)];
  };
  const head = (base: XY, e: XY): XY[] => {
    const n: XY = [-e[1] * (A.headWidth / 2), e[0] * (A.headWidth / 2)];
    return [add(base, n), add(base, scale(e, A.headLength)), sub(base, n), add(base, n)];
  };
  const L = A.length;
  const turns = (m.left ? 1 : 0) + (m.right ? 1 : 0);
  if (!m.ahead && !turns) return rings;
  // A turn on its own: the shaft sits a little to the other side, so the arrow stays in its lane.
  const shift = !m.ahead && turns === 1 ? (m.left ? -0.35 : 0.35) : 0;
  const shaftEnd = m.ahead ? L - A.headLength + 0.05 : L * 0.55 + A.shaft / 2;
  rings.push(rect([0, shift], [shaftEnd, shift], A.shaft));
  if (m.ahead) rings.push(head([L - A.headLength, shift], [1, 0]));
  const theta = (40 * Math.PI) / 180;
  for (const [on, side] of [[m.left, 1], [m.right, -1]] as const) {
    if (!on) continue;
    const from: XY = [m.ahead ? L * 0.35 : L * 0.55, shift];
    const e: XY = [Math.cos(theta), side * Math.sin(theta)];
    const to = add(from, scale(e, 0.6));
    rings.push(rect(from, add(to, scale(e, 0.05)), A.shaft), head(to, e));
  }
  return rings;
}

/**
 * The markings of a road, in its own local metres. `tapers` narrow them where
 * the road blends into another; `zones` come from `markingZones`.
 */
export function roadMarkings(road: Road, tapers: RoadTapers | undefined, zones: MarkingZones = emptyZones()): MarkingLine[] {
  const p = road.properties;
  if (p.roadClass === 'service') return [];
  const g = roadGeometry(road);
  const L = g.length;
  if (L < 2) return [];
  const fast = isFast(road);
  const speed = fast ? 'fast' : 'slow';
  const cs = crossSection(road, tapers);
  const twoWay = cs.twoWay && !p.ramp;
  const edged = EDGED.has(p.roadClass) || p.ramp;
  const edgeW = p.roadClass === 'motorway' ? MARKING_SPEC.edge.motorway.width : MARKING_SPEC.edge[speed].width;
  const prof = cs.prof;

  const tracks: Track[] = [];
  for (const h of cs.halves) {
    if (edged) {
      tracks.push({ kind: 'edge', side: h.outerZone, offsetAt: cs.pos(h, (s) => cs.running(h, s) - edgeW / 2) });
      if (h.innerZone) tracks.push({ kind: 'edge', side: h.innerZone, offsetAt: cs.pos(h, h.a + edgeW / 2) });
    }
    tracks.push(...laneTracks(cs, h, L, MARKING_SPEC.laneDrop.lead[speed]));
  }
  // The centre line of a two-way road (a minor road only when it is wide enough: about 5 m of running lanes).
  const ghosts: Ghost[] = twoWay ? tapers?.ghosts ?? [] : [];
  const ghostSpans = ghosts.map(ghostSpan);
  if (twoWay && (edged || lanesAcross(p) * cs.lw >= 5)) {
    tracks.push({ kind: 'centre', offsetAt: cs.pos(cs.halves[0], 0), ...(ghosts.length ? { ivs: minus([[0, L]], ghostSpans) } : {}) });
  }
  // Ghost islands: broken lines round the island (not across the junction's mouth).
  for (const gh of ghosts) {
    const [g0, g5] = ghostSpan(gh);
    const sides: Interval[] = [[g0, gh.at - gh.mouth], [gh.at + gh.mouth, g5]];
    for (const h of cs.halves) tracks.push({ kind: 'warning', offsetAt: cs.pos(h, 0), ivs: sides });
  }

  // Structure spans (no markings drawn in tunnels).
  const spans = road.structures.map((s) => ({ kind: s.kind, from: Math.max(0, s.from), to: Math.min(L, s.to) })).filter((s) => s.to > s.from);
  const structureAt = (s: number) => spans.find((x) => s >= x.from && s <= x.to)?.kind ?? null;
  const cuts = [...new Set(spans.flatMap((s) => [s.from, s.to]))];
  const splitAt = (ivs: Interval[]) => ivs.flatMap(([a, b]) => {
    const inside = cuts.filter((c) => c > a && c < b).sort((x, y) => x - y);
    const pts = [a, ...inside, b];
    return pts.slice(1).map((e, i) => [pts[i], e] as Interval);
  });
  const hasTapers = !!(tapers?.start || tapers?.end) || laneZoneSpans(road, tapers).length > 0;
  const out: MarkingLine[] = [];
  const emit = (track: Track, a: number, b: number, kind: MarkingKind, width: number) => {
    if (b - a < 0.05) return;
    const structure = structureAt((a + b) / 2);
    if (structure === 'tunnel') return;
    let pts = slice(g.xy, a, b, g.cum);
    let along = cumulative(pts).map((d) => d + a);
    if (hasTapers && b - a > 2) {
      const d = densify(pts, 2);
      pts = d.points;
      along = d.along.map((x) => x + a);
    }
    const off = offsetLineIdx(pts, along.map(track.offsetAt));
    if (off.points.length >= 2) out.push({ xy: off.points, kind, width, structure });
  };
  const dashes = (track: Track, ivs: Interval[], mark: number, gap: number, kind: MarkingKind, width: number, skipTaper: boolean) => {
    for (const [a, b] of ivs) {
      for (let s = a; s < b - 0.05; s += mark + gap) {
        const e = Math.min(s + mark, b);
        if (skipTaper && blind((s + e) / 2)) continue;
        // (Cut where a bridge or tunnel starts.)
        for (const [x, y] of splitAt([[s, e]])) emit(track, x, y, kind, width);
      }
    }
  };

  const visible = minus([[0, L]], zones.stop);
  // Lane lines end where the road tapers into a road whose lanes are not known (its lanes merge there).
  const blind = (s: number) => { const pr = prof(s); return !!pr.taper && !pr.link?.lanes; };
  for (const t of tracks) {
    const where = t.ivs ? within(visible, t.ivs) : visible;
    if (t.kind === 'edge') {
      const broken = t.side ? zones[t.side] : [];
      for (const [a, b] of splitAt(minus(where, broken))) emit(t, a, b, 'edge', edgeW);
      dashes(t, within(where, broken), MARKING_SPEC.mouth.mark, MARKING_SPEC.mouth.gap, 'mouth', edgeW, false);
    } else if (t.kind === 'centre') {
      const c = MARKING_SPEC.centre[speed], w = MARKING_SPEC.warning[speed];
      dashes(t, minus(where, zones.warn), c.mark, c.gap, 'centre', c.width, false);
      dashes(t, within(where, zones.warn), w.mark, w.gap, 'warning', w.width, false);
    } else if (t.kind === 'warning') {
      const w = MARKING_SPEC.warning[speed];
      dashes(t, where, w.mark, w.gap, 'warning', w.width, false);
    } else if (t.kind === 'laneDrop') {
      const d = MARKING_SPEC.laneDrop[speed];
      dashes(t, where, d.mark, d.gap, 'laneDrop', d.width, false);
    } else {
      const l = MARKING_SPEC.lane[speed];
      dashes(t, where, l.mark, l.gap, 'lane', l.width, true);
    }
  }
  for (const gore of zones.gores ?? []) out.push(...goreMarkings(gore, fast));
  const A = MARKING_SPEC.arrow[speed];
  // Ghost islands: hatching where no turn lane uses the island, right-turn arrows in the turn lanes.
  const pointOff = (s: number, y: number): XY => { const at = pointAt(g.xy, s, g.cum); return add(at.point, scale([-at.dir[1], at.dir[0]], y)); };
  for (const gh of ghosts) {
    const hF = cs.halves.find((h) => h.dir === 'forward')!, hB = cs.halves.find((h) => h.dir === 'backward')!;
    const yF = cs.pos(hF, 0), yB = cs.pos(hB, 0);
    const [g0, g5] = ghostSpan(gh);
    const g1 = gh.at - gh.mouth - gh.turn, g2 = gh.at - gh.mouth, g3 = gh.at + gh.mouth, g4 = gh.at + gh.mouth + gh.turn;
    const hatched: Interval[] = [[g0, gh.fwd ? g1 : g2], [gh.back ? g4 : g3, g5]];
    const H = MARKING_SPEC.gore.hatch[speed];
    for (const [a, b] of hatched) {
      for (let s = a + H.spacing / 2; s < b; s += H.spacing) {
        const w = Math.abs(yF(s) - yB(s));
        if (w < 0.5 || s + w > b) continue;
        const structure = structureAt(s);
        if (structure === 'tunnel') continue;
        out.push({ xy: [pointOff(s, yB(s)), pointOff(s + w, yF(s + w))], kind: 'hatch', width: H.width, structure });
      }
    }
    // A right-turn arrow in each turn lane, pointing into the junction.
    for (const [on, dir] of [[gh.fwd, 1], [gh.back, -1]] as const) {
      if (!on || gh.turn < A.length + 2) continue;
      const mid = dir === 1 ? g2 - A.before - A.length / 2 : g3 + A.before + A.length / 2;
      const structure = structureAt(mid);
      if (structure === 'tunnel') continue;
      const at = pointAt(g.xy, mid, g.cum);
      const travel: XY = dir === 1 ? at.dir : [-at.dir[0], -at.dir[1]];
      const leftOf: XY = [-travel[1], travel[0]];
      const base = sub(pointOff(mid, (yF(mid) + yB(mid)) / 2), scale(travel, A.length / 2));
      for (const ring of arrowRings({ left: false, ahead: false, right: true }, A)) {
        out.push({ xy: ring.map(([u, v]) => add(add(base, scale(travel, u)), scale(leftOf, v))), area: true, kind: 'arrow', width: 0, structure });
      }
    }
  }
  // Lane arrows on approaches with two or more lanes.
  const changing = laneZoneSpans(road, tapers);
  for (const site of zones.arrows ?? []) {
    const h = cs.halves.find((x) => x.dir === site.dir);
    if (!h) continue;
    const back = site.dir === 'forward' ? -1 : 1; // towards where the traffic comes from
    for (const rep of A.repeats) {
      const tip = site.line + back * (A.before + rep);
      const mid = tip + (back * A.length) / 2;
      if (mid - A.length / 2 < 0 || mid + A.length / 2 > L) continue;
      if (zones.stop.some(([a, b]) => mid > a && mid < b) || changing.some(([a, b]) => mid > a - 5 && mid < b + 5)) continue;
      const n = Math.round(h.lanes.whole(mid));
      if (n < 2) continue;
      const structure = structureAt(mid);
      if (structure === 'tunnel') continue;
      const at = pointAt(g.xy, mid, g.cum);
      const travel: XY = site.dir === 'forward' ? at.dir : [-at.dir[0], -at.dir[1]];
      const leftOf: XY = [-travel[1], travel[0]];
      const normal: XY = [-at.dir[1], at.dir[0]];
      const moves = laneMoves(n, site);
      for (let i = 0; i < n; i++) {
        // (Lanes counted from the inner edge in the cross-section; lane 0 here is the nearside one.)
        const off = cs.pos(h, h.a + (n - 1 - i + 0.5) * cs.lw)(mid);
        const base = sub(add(at.point, scale(normal, off)), scale(travel, A.length / 2));
        for (const ring of arrowRings(moves[i], A)) {
          out.push({ xy: ring.map(([u, v]) => add(add(base, scale(travel, u)), scale(leftOf, v))), area: true, kind: 'arrow', width: 0, structure });
        }
      }
    }
  }
  return out;
}

