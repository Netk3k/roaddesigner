import {
  cross, cumulative, densify, mergeIntervals, nearestOnLine, offsetLineIdx, pointAt, slice, type Interval, type XY,
} from '../geometry/polyline';
import { carriagewayWidth, reserveWidth } from '../roadPresets';
import { baseLanes, laneLayout, lanesAcross, laneZoneSpans, type DirLanes } from './laneLayout';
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
  /**
   * Lane drop line (diag. 1005.1): wider, shorter dashes beside a lane that
   * ends or has just been added, over its taper and a lead-in (m).
   */
  laneDrop: { slow: { mark: 2, gap: 2, width: 0.2 }, fast: { mark: 2, gap: 2, width: 0.3 }, lead: { slow: 40, fast: 100 } },
  /** Length of warning line before a junction (m). */
  warnLength: { slow: 30, fast: 50 },
} as const;

export type MarkingKind = 'edge' | 'lane' | 'centre' | 'warning' | 'mouth' | 'laneDrop';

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
  /** The road's end where it runs onto another road's surface: drawn beneath that road, so it stops at its edge. */
  under: Interval[];
}

const emptyZones = (): MarkingZones => ({ stop: [], left: [], right: [], inner: [], warn: [], under: [] });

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
  for (const a of roads) {
    const ga = roadGeometry(a);
    if (ga.length < 2) continue;
    const halfA = a.properties.width / 2;
    for (const atEnd of [false, true]) {
      const endXY = atEnd ? ga.xy[ga.xy.length - 1] : ga.xy[0];
      const endLL = ga.proj.toLngLat(endXY);
      // (A junction there draws its own lines.)
      if (junctions.some((j) => { const q = ga.proj.toLocal(j.position); return Math.hypot(q[0] - endXY[0], q[1] - endXY[1]) < 20; })) continue;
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
        if (b.id && t1 - t0 > 0.5 && side !== 0) zonesOf(b.id)[side > 0 ? 'left' : 'right'].push([t0, t1]);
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
  const pos = (h: Half, x: number | ((s: number) => number)) => (s: number) => {
    const pr = prof(s);
    const o = pr.own[h.cw], d = pr.cw[h.cw];
    const y = h.inner + h.sigma * (typeof x === 'number' ? x : x(s));
    return d.offset + ((y - o.offset) * d.width) / o.width;
  };
  const running = (h: Half, s: number) => h.a + h.lanes.at(s) * lw;
  return { W0, lw, halves, twoWay: !p.dual && !p.oneway, prof, pos, running };
}

interface Track {
  kind: 'edge' | 'lane' | 'centre' | 'laneDrop';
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
  if (twoWay && (edged || lanesAcross(p) * cs.lw >= 5)) tracks.push({ kind: 'centre', offsetAt: cs.pos(cs.halves[0], 0) });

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
    } else if (t.kind === 'laneDrop') {
      const d = MARKING_SPEC.laneDrop[speed];
      dashes(t, where, d.mark, d.gap, 'laneDrop', d.width, false);
    } else {
      const l = MARKING_SPEC.lane[speed];
      dashes(t, where, l.mark, l.gap, 'lane', l.width, true);
    }
  }
  return out;
}
