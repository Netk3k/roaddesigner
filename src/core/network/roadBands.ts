import { cumulative, densify, offsetLineIdx, slice, type Interval, type XY } from '../geometry/polyline';
import { reserveWidth } from '../roadPresets';
import type { Road, StructureSpan } from '../types';
import { crossSection, isFast, minus, type MarkingZones } from './laneMarkings';
import { laneZoneSpans } from './laneLayout';
import type { RoadTapers } from './roadBlend';
import { roadGeometry } from './roadGeometry';

/**
 * The bands a designed road is built from, beside and between its running
 * lanes, as true-scale polygons: hard shoulders and hard strips (paved, beside
 * the edge lines), the central reserve of a dual carriageway (grass, or paved
 * where it is narrow, with a safety barrier on fast roads). Shown when zoomed
 * right in, so a motorway reads as hard shoulder / running lanes / reserve /
 * running lanes / hard shoulder. (No grass verges outside the road: they read
 * as an outline round it.)
 */

/** Widths (m) of each band. One table, to check and adjust. */
export const BAND_SPEC = {
  /** A paved strip at least this wide is a hard shoulder; narrower ones are hard strips. */
  shoulderFrom: 2.5,
  /** Narrower strips are not drawn. */
  minStrip: 0.3,
  /** Reserves this wide or wider are grass unless set otherwise. */
  grassReserveFrom: 2.5,
  /** Central reserve safety barrier (a steel or concrete barrier seen from above). */
  barrierWidth: 0.6,
  /** No barrier where the reserve is narrower than this (where it tapers away). */
  barrierMinReserve: 1,
} as const;

export type BandKind = 'shoulder' | 'strip' | 'reserve';

export interface RoadBand {
  kind: BandKind;
  /** Grass or paved (shoulders and strips are paved; the reserve either). */
  surface: 'grass' | 'paved';
  /** Closed ring, local metres (the road's own projection). */
  ring: XY[];
  structure: StructureSpan['kind'] | null;
}

export interface RoadBands {
  bands: RoadBand[];
  /** Central reserve barrier lines, local metres. */
  barriers: { xy: XY[]; structure: StructureSpan['kind'] | null }[];
}

/** The reserve surface when none is chosen: grass when it is wide enough, else paved. */
export const autoReserveSurface = (p: Road['properties']): 'grass' | 'paved' =>
  reserveWidth(p) >= BAND_SPEC.grassReserveFrom ? 'grass' : 'paved';

/** Surface of a dual road's central reserve (paved on bridges whatever it is set to). */
export const reserveSurface = (road: Road): 'grass' | 'paved' => road.properties.reserveSurface ?? autoReserveSurface(road.properties);

/** Whether a dual road has a barrier along its central reserve (motorways and roads over 40 mph). */
export const hasReserveBarrier = (road: Road): boolean =>
  road.properties.dual && (road.properties.roadClass === 'motorway' || isFast(road));

const emptyZones = (): MarkingZones => ({ stop: [], left: [], right: [], inner: [], warn: [], under: [], gores: [], arrows: [] });

/**
 * What bands and footprints are cut from: the road's cross-section, its
 * structure pieces, and ribbons between two offsets along a stretch of it.
 */
function ribbonKit(road: Road, tapers: RoadTapers | undefined, tunnels: boolean) {
  const g = roadGeometry(road);
  const L = g.length;
  if (L < 2) return null;
  const cs = crossSection(road, tapers);
  const hasTapers = !!(tapers?.start || tapers?.end) || laneZoneSpans(road, tapers).length > 0;

  // Structure pieces along the road.
  const spans = road.structures
    .map((s) => ({ kind: s.kind, from: Math.max(0, s.from), to: Math.min(L, s.to) }))
    .filter((s) => s.to - s.from > 0.2)
    .sort((a, b) => a.from - b.from);
  const pieces: { iv: Interval; structure: StructureSpan['kind'] | null }[] = [];
  let cursor = 0;
  for (const s of spans) {
    if (s.from < cursor) continue;
    if (s.from - cursor > 0.05) pieces.push({ iv: [cursor, s.from], structure: null });
    pieces.push({ iv: [s.from, s.to], structure: s.kind });
    cursor = s.to;
  }
  if (L - cursor > 0.05) pieces.push({ iv: [cursor, L], structure: null });
  const structured = (ivs: Interval[]) => pieces.flatMap((pc) =>
    ivs.flatMap(([a, b]) => {
      const lo = Math.max(a, pc.iv[0]), hi = Math.min(b, pc.iv[1]);
      return hi - lo > 0.05 && (tunnels || pc.structure !== 'tunnel') ? [{ iv: [lo, hi] as Interval, structure: pc.structure }] : [];
    }));

  /** Centreline points over [a, b], with their distances along (dense where the road tapers). */
  const stretch = (a: number, b: number) => {
    let pts = slice(g.xy, a, b, g.cum);
    let along = cumulative(pts).map((d) => d + a);
    if (hasTapers && b - a > 2) {
      const d = densify(pts, 2);
      pts = d.points;
      along = d.along.map((x) => x + a);
    }
    return { pts, along };
  };
  /** The band between two signed offsets (functions of the distance along). */
  const ribbon = (a: number, b: number, lo: (s: number) => number, hi: (s: number) => number): XY[] | null => {
    const { pts, along } = stretch(a, b);
    if (pts.length < 2) return null;
    const left = offsetLineIdx(pts, along.map(hi)).points;
    const right = offsetLineIdx(pts, along.map(lo)).points;
    if (left.length < 2 || right.length < 2) return null;
    const ring = [...left, ...right.reverse()];
    ring.push(ring[0]);
    return ring;
  };
  return { g, L, cs, structured, ribbon };
}

/**
 * The bands of a road. `zones` (from `markingZones`) open the reserve where a
 * road crosses it and stop shoulders where the road is inside a junction or
 * runs onto another road, and across side roads' mouths. The reserve is drawn
 * under every road surface, so other roads and junctions cover it where they
 * meet; nothing is drawn in tunnels, and on bridges only the carriageway
 * bands and a paved reserve.
 */
export function roadBands(road: Road, tapers: RoadTapers | undefined, zones: MarkingZones = emptyZones()): RoadBands {
  const p = road.properties;
  const out: RoadBands = { bands: [], barriers: [] };
  const kit = ribbonKit(road, tapers, false);
  if (!kit) return out;
  const { L, g, cs, structured, ribbon } = kit;
  const add = (kind: BandKind, surface: RoadBand['surface'], ivs: Interval[], lo: (s: number) => number, hi: (s: number) => number, bridges = true) => {
    for (const { iv: [a, b], structure } of structured(ivs)) {
      if (structure === 'bridge' && !bridges) continue;
      const ring = ribbon(a, b, lo, hi);
      if (ring) out.bands.push({ kind, surface, ring, structure });
    }
  };

  const visible = minus([[0, L]], zones.stop);

  // Hard shoulders and strips, beside the running lanes (they follow lanes gained and dropped).
  for (const h of cs.halves) {
    const strips = [
      { w: h.b, from: (s: number) => cs.running(h, s), zone: zones[h.outerZone] },
      { w: h.a, from: () => 0, zone: h.innerZone ? zones[h.innerZone] : [] },
    ];
    for (const st of strips) {
      if (st.w < BAND_SPEC.minStrip) continue;
      const a = cs.pos(h, st.from), b = cs.pos(h, (s) => st.from(s) + st.w);
      add(st.w >= BAND_SPEC.shoulderFrom ? 'shoulder' : 'strip', 'paved', minus(visible, st.zone),
        (s) => Math.min(a(s), b(s)), (s) => Math.max(a(s), b(s)));
    }
  }

  // The central reserve, between the carriageways' inner edges (it narrows away where a dual becomes single).
  if (p.dual) {
    const [hf, hb] = cs.halves;
    const top = cs.pos(hf, 0), bottom = cs.pos(hb, 0);
    // (Where the carriageways overlap, converging onto a single road, there is no reserve.)
    const hi = (s: number) => Math.max(top(s), (top(s) + bottom(s)) / 2), lo = (s: number) => Math.min(bottom(s), (top(s) + bottom(s)) / 2);
    const ivs = minus(visible, zones.inner);
    const surface = reserveSurface(road);
    for (const { iv: [a, b], structure } of structured(ivs)) {
      const ring = ribbon(a, b, lo, hi);
      if (ring) out.bands.push({ kind: 'reserve', surface: structure === 'bridge' ? 'paved' : surface, ring, structure });
    }
    if (hasReserveBarrier(road)) {
      const wideEnough = (s: number) => hi(s) - lo(s) >= BAND_SPEC.barrierMinReserve;
      for (const { iv: [a, b], structure } of structured(ivs)) {
        // (Trim it where the reserve tapers away.)
        let s0 = a, s1 = b;
        while (s0 < s1 && !wideEnough(s0)) s0 = Math.min(s1, s0 + 1);
        while (s1 > s0 && !wideEnough(s1)) s1 = Math.max(s0, s1 - 1);
        if (s1 - s0 < 0.5) continue;
        const xy = slice(g.xy, s0, s1, g.cum);
        if (xy.length >= 2) out.barriers.push({ xy, structure });
      }
    }
  }
  return out;
}

export type FootprintPart = 'carriageway' | BandKind | 'gore' | 'merge';

export interface Footprint {
  part: FootprintPart;
  surface: 'grass' | 'paved';
  /** Closed ring, local metres (the road's own projection). */
  ring: XY[];
  structure: StructureSpan['kind'] | null;
  /** Which way its traffic runs, for a dual road's carriageways. */
  dir?: 'forward' | 'backward';
}

/**
 * The ground a designed road takes up, as polygons that tile it without
 * overlapping, for GIS export: each carriageway's running lanes (both
 * directions of a two-way road together, with any ghost island), its hard
 * shoulders and strips, the central reserve, and the gores where it joins or
 * leaves another road. Like the drawing they follow lane changes and tapers;
 * they stop where the road is inside a junction (the junction's own area
 * covers that). Where it runs onto another road its whole width is one
 * `merge` piece, which overlaps that road (the export cuts it back to the
 * part outside). Tunnels are included.
 */
export function roadFootprints(road: Road, tapers: RoadTapers | undefined, zones: MarkingZones = emptyZones()): Footprint[] {
  const out: Footprint[] = [];
  const kit = ribbonKit(road, tapers, true);
  if (!kit) return out;
  const { L, cs, structured, ribbon } = kit;
  const p = road.properties;
  const visible = minus([[0, L]], [...zones.stop, ...zones.under]);
  const add = (part: FootprintPart, surface: Footprint['surface'], ivs: Interval[], lo: (s: number) => number, hi: (s: number) => number, dir?: Footprint['dir']) => {
    for (const { iv: [a, b], structure } of structured(ivs)) {
      const ring = ribbon(a, b, lo, hi);
      if (ring) out.push({ part, surface, ring, structure, ...(dir ? { dir } : {}) });
    }
  };
  const span = (x: (s: number) => number, y: (s: number) => number) =>
    [(s: number) => Math.min(x(s), y(s)), (s: number) => Math.max(x(s), y(s))] as const;
  // Running lanes.
  if (cs.twoWay) {
    const [hf, hb] = cs.halves;
    add('carriageway', 'paved', visible, ...span(cs.pos(hb, (s) => cs.running(hb, s)), cs.pos(hf, (s) => cs.running(hf, s))));
  } else {
    for (const h of cs.halves) add('carriageway', 'paved', visible, ...span(cs.pos(h, h.a), cs.pos(h, (s) => cs.running(h, s))), p.dual ? h.dir : undefined);
  }
  // Shoulders and strips (the whole road: a strip crossing a side road's mouth is still paved).
  for (const h of cs.halves) {
    const strips = [
      { w: h.b, from: (s: number) => cs.running(h, s) },
      { w: h.a, from: () => 0 },
    ];
    for (const st of strips) {
      if (st.w < 0.05) continue;
      add(st.w >= BAND_SPEC.shoulderFrom ? 'shoulder' : 'strip', 'paved', visible, ...span(cs.pos(h, st.from), cs.pos(h, (s) => st.from(s) + st.w)), p.dual ? h.dir : undefined);
    }
  }
  // The central reserve.
  if (p.dual) {
    const [hf, hb] = cs.halves;
    const top = cs.pos(hf, 0), bottom = cs.pos(hb, 0);
    const hi = (s: number) => Math.max(top(s), (top(s) + bottom(s)) / 2), lo = (s: number) => Math.min(bottom(s), (top(s) + bottom(s)) / 2);
    const surface = reserveSurface(road);
    for (const { iv: [a, b], structure } of structured(minus(visible, zones.inner))) {
      if (structure === 'tunnel') continue;
      const ring = ribbon(a, b, lo, hi);
      if (ring && Math.abs(ringArea(ring)) > 0.5) out.push({ part: 'reserve', surface: structure === 'bridge' ? 'paved' : surface, ring, structure });
    }
  }
  // Where it runs onto another road: its whole width, as one piece (the
  // export cuts away the part over the other road).
  const merging = zones.under;
  if (merging.length) {
    const outer = cs.halves.flatMap((h) => [cs.pos(h, 0), cs.pos(h, (s) => cs.running(h, s) + h.b)]);
    const lo = (s: number) => Math.min(...outer.map((f) => f(s))), hi = (s: number) => Math.max(...outer.map((f) => f(s)));
    add('merge', 'paved', merging, lo, hi);
  }
  // Gores.
  for (const gore of zones.gores) {
    const ring = [...gore.a, ...gore.b.slice().reverse()];
    ring.push(ring[0]);
    out.push({ part: 'gore', surface: 'paved', ring, structure: null });
  }
  return out.filter((f) => Math.abs(ringArea(f.ring)) > 0.05);
}

/** Signed area of a closed ring (m², positive anticlockwise). */
export function ringArea(ring: XY[]): number {
  let a = 0;
  for (let i = 1; i < ring.length; i++) a += ring[i - 1][0] * ring[i][1] - ring[i][0] * ring[i - 1][1];
  return a / 2;
}
