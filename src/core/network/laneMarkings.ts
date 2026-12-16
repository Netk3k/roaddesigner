import {
  cross, cumulative, densify, mergeIntervals, nearestOnLine, offsetLineIdx, pointAt, slice, type Interval, type XY,
} from '../geometry/polyline';
import { carriagewayWidth } from '../roadPresets';
import type { DesignDocument, Road, StructureSpan } from '../types';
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
  /** Length of warning line before a junction (m). */
  warnLength: { slow: 30, fast: 50 },
} as const;

export type MarkingKind = 'edge' | 'lane' | 'centre' | 'warning' | 'mouth';

export interface MarkingLine {
  /** Local metres (the road's own projection). */
  xy: XY[];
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
}

const emptyZones = (): MarkingZones => ({ stop: [], left: [], right: [], inner: [], warn: [] });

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
    for (const k of ['stop', 'left', 'right', 'inner', 'warn'] as const) z[k] = mergeIntervals(z[k]);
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
  for (const a of roads) {
    const ga = roadGeometry(a);
    if (ga.length < 2) continue;
    const halfA = a.properties.width / 2;
    for (const atEnd of [false, true]) {
      const endXY = atEnd ? ga.xy[ga.xy.length - 1] : ga.xy[0];
      const endLL = ga.proj.toLngLat(endXY);
      // (A junction there draws its own lines.)
      if (junctions.some((j) => { const q = ga.proj.toLocal(j.position); return Math.hypot(q[0] - endXY[0], q[1] - endXY[1]) < 20; })) continue;
      for (const b of roadsNear(endLL, roads, 30)) {
        if (b === a) continue;
        const gb = roadGeometry(b);
        const halfB = b.properties.width / 2;
        const nEnd = nearestOnLine(gb.xy, gb.proj.toLocal(endLL), gb.cum);
        if (nEnd.offset > halfB + 1 || nEnd.along < 1 || nEnd.along > gb.length - 1) continue;
        // Walk back along this road while it overlaps the other one.
        let s0 = atEnd ? ga.length : 0;
        let t0 = nEnd.along, t1 = nEnd.along, side = 0;
        for (let k = 0; k <= Math.min(400, ga.length); k += 1) {
          const s = atEnd ? ga.length - k : k;
          const p = gb.proj.toLocal(ga.proj.toLngLat(pointAt(ga.xy, s, ga.cum).point));
          const n = nearestOnLine(gb.xy, p, gb.cum);
          if (n.offset >= halfB + halfA) break;
          s0 = s;
          t0 = Math.min(t0, n.along); t1 = Math.max(t1, n.along);
          const dir = pointAt(gb.xy, Math.min(Math.max(n.along, 0.01), gb.length - 0.01), gb.cum).dir;
          side += cross(dir, [p[0] - n.point[0], p[1] - n.point[1]]);
        }
        zonesOf(a.id).stop.push(atEnd ? [s0, ga.length] : [0, s0]);
        if (t1 - t0 > 0.5 && side !== 0) zonesOf(b.id)[side > 0 ? 'left' : 'right'].push([t0, t1]);
      }
    }
  }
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

/** A road's cross-section: carriageways, lanes and the paved strips beside them. */
export interface CrossSection {
  /** Width of one carriageway (or of the road), metres. */
  W0: number;
  /** Running lanes per carriageway, and their width. */
  n: number;
  lw: number;
  /** Paved width beside the running lanes on the nearside (hard shoulder or strip) and the offside. */
  nearStrip: number;
  offStrip: number;
  /** 1 and -1 for the carriageways of a dual road (left / right of the drawing direction), 0 for a single one. */
  carriageways: number[];
  prof: (s: number) => ReturnType<typeof profileAt>;
  /**
   * Signed offset from the centreline (+ left of the drawing direction) of a
   * point `x` metres across carriageway `cw` from its nearside edge, at a
   * distance along (tapers narrow the whole cross-section).
   */
  at: (cw: number, x: number) => (s: number) => number;
}

export function crossSection(road: Road, tapers: RoadTapers | undefined): CrossSection {
  const p = road.properties;
  const L = roadGeometry(road).length;
  const W0 = carriagewayWidth(p);
  const n = Math.max(1, Math.round(p.dual ? p.lanes / 2 : p.lanes));
  const lw = Math.min(p.laneWidth, W0 / n);
  const extra = Math.max(0, W0 - n * lw);
  // Dual carriageways and one-way roads (slip roads): a hard shoulder (or wider strip) on the
  // nearside, a narrow strip on the offside; two-way roads the same strip each side.
  const nearStrip = p.dual || p.oneway ? (extra >= 3 ? extra - 0.7 : extra / 2) : extra / 2;
  const prof = (s: number) => profileAt(road, s, L, tapers);
  const at = (cw: number, x: number) => (s: number) => {
    const pr = prof(s);
    const k = pr.width / W0;
    const centre = cw === 0 ? 0 : cw * pr.offset;
    const fromCentre = (W0 / 2 - x) * k;
    return cw === -1 ? centre - fromCentre : centre + fromCentre;
  };
  return { W0, n, lw, nearStrip, offStrip: extra - nearStrip, carriageways: p.dual ? [1, -1] : [0], prof, at };
}

interface Track {
  kind: 'edge' | 'lane' | 'centre';
  /** Which edge zone breaks it (edges only). */
  side?: 'left' | 'right' | 'inner';
  /** Signed offset from the centreline (+ left of the drawing direction) at a distance along. */
  offsetAt: (s: number) => number;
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
  const { n, lw, nearStrip } = cs;
  const twoWay = !p.dual && !p.oneway && !p.ramp;
  const edged = EDGED.has(p.roadClass) || p.ramp;
  const edgeW = p.roadClass === 'motorway' ? MARKING_SPEC.edge.motorway.width : MARKING_SPEC.edge[speed].width;
  const prof = cs.prof;

  const tracks: Track[] = [];
  for (const cw of cs.carriageways) {
    const at = (x: number) => cs.at(cw, x);
    if (edged) {
      tracks.push({ kind: 'edge', side: cw === -1 ? 'right' : 'left', offsetAt: at(nearStrip + edgeW / 2) });
      tracks.push({ kind: 'edge', side: cw === 0 ? 'right' : 'inner', offsetAt: at(nearStrip + n * lw - edgeW / 2) });
    }
    const centreAt = twoWay ? Math.floor(n / 2) : -1;
    for (let i = 1; i < n; i++) {
      tracks.push({ kind: i === centreAt ? 'centre' : 'lane', offsetAt: at(nearStrip + i * lw) });
    }
    // A minor road gets a centre line only when it is wide enough (about 5 m of running lanes).
    if (!edged && twoWay && n * lw < 5) for (let t = tracks.length - 1; t >= 0; t--) if (tracks[t].kind === 'centre') tracks.splice(t, 1);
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
  const hasTapers = !!(tapers?.start || tapers?.end);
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
        if (skipTaper && prof((s + e) / 2).taper) continue;
        // (Cut where a bridge or tunnel starts.)
        for (const [x, y] of splitAt([[s, e]])) emit(track, x, y, kind, width);
      }
    }
  };

  const visible = minus([[0, L]], zones.stop);
  for (const t of tracks) {
    if (t.kind === 'edge') {
      const broken = t.side ? zones[t.side] : [];
      for (const [a, b] of splitAt(minus(visible, broken))) emit(t, a, b, 'edge', edgeW);
      dashes(t, within(visible, broken), MARKING_SPEC.mouth.mark, MARKING_SPEC.mouth.gap, 'mouth', edgeW, false);
    } else if (t.kind === 'centre') {
      const c = MARKING_SPEC.centre[speed], w = MARKING_SPEC.warning[speed];
      dashes(t, minus(visible, zones.warn), c.mark, c.gap, 'centre', c.width, false);
      dashes(t, within(visible, zones.warn), w.mark, w.gap, 'warning', w.width, false);
    } else {
      // Lane lines end where the road tapers into another (its lanes merge there).
      const l = MARKING_SPEC.lane[speed];
      dashes(t, visible, l.mark, l.gap, 'lane', l.width, hasTapers);
    }
  }
  return out;
}
