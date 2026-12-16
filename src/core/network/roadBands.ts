import { cumulative, densify, offsetLineIdx, slice, type Interval, type XY } from '../geometry/polyline';
import { reserveWidth } from '../roadPresets';
import type { Road, RoadClass, StructureSpan } from '../types';
import { crossSection, isFast, minus, type MarkingZones } from './laneMarkings';
import type { RoadTapers } from './roadBlend';
import { roadGeometry } from './roadGeometry';

/**
 * The bands a designed road is built from, beside and between its running
 * lanes, as true-scale polygons: hard shoulders and hard strips (paved, beside
 * the edge lines), the central reserve of a dual carriageway (grass, or paved
 * where it is narrow, with a safety barrier on fast roads) and the grass
 * verges outside the carriageway. Shown when zoomed right in, so a motorway
 * reads as verge / hard shoulder / running lanes / reserve / running lanes /
 * hard shoulder / verge.
 */

/** Widths (m) of each band. One table, to check and adjust. */
export const BAND_SPEC = {
  /** Grass verge each side, by class (outside the carriageway edge). */
  verge: { motorway: 3, trunk: 2.5, primary: 2, secondary: 1.5, tertiary: 1.5, minor: 1, service: 0 } as Record<RoadClass, number>,
  /** Slip and link roads: verges no wider than this. */
  rampVerge: 2,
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

export type BandKind = 'verge' | 'shoulder' | 'strip' | 'reserve';

export interface RoadBand {
  kind: BandKind;
  /** Grass or paved (verges are grass, shoulders and strips paved). */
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

export const vergeWidth = (road: Road): number => {
  const p = road.properties;
  const w = BAND_SPEC.verge[p.roadClass] ?? 0;
  return p.ramp ? Math.min(w, BAND_SPEC.rampVerge) : w;
};

const emptyZones = (): MarkingZones => ({ stop: [], left: [], right: [], inner: [], warn: [] });

/**
 * The bands of a road. `zones` (from `markingZones`) open the reserve where a
 * road crosses it and stop shoulders where the road is inside a junction or
 * runs onto another road, and across side roads' mouths. Verges are drawn
 * under every road surface, so other roads and junctions cover them where
 * they meet; nothing is drawn in tunnels, and on bridges only the carriageway
 * bands and a paved reserve.
 */
export function roadBands(road: Road, tapers: RoadTapers | undefined, zones: MarkingZones = emptyZones()): RoadBands {
  const p = road.properties;
  const out: RoadBands = { bands: [], barriers: [] };
  const g = roadGeometry(road);
  const L = g.length;
  if (L < 2) return out;
  const cs = crossSection(road, tapers);
  const hasTapers = !!(tapers?.start || tapers?.end);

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
      return hi - lo > 0.05 && pc.structure !== 'tunnel' ? [{ iv: [lo, hi] as Interval, structure: pc.structure }] : [];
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
  const add = (kind: BandKind, surface: RoadBand['surface'], ivs: Interval[], lo: (s: number) => number, hi: (s: number) => number, bridges = true) => {
    for (const { iv: [a, b], structure } of structured(ivs)) {
      if (structure === 'bridge' && !bridges) continue;
      const ring = ribbon(a, b, lo, hi);
      if (ring) out.bands.push({ kind, surface, ring, structure });
    }
  };
  const visible = minus([[0, L]], zones.stop);
  const sideZone = (cw: number, near: boolean): Interval[] => {
    // Which edge zone of `markingZones` covers this side of this carriageway.
    if (cw === 0) return near ? zones.left : zones.right;
    if (near) return cw === 1 ? zones.left : zones.right;
    return zones.inner;
  };

  // Hard shoulders and strips, inside the carriageway's edges.
  for (const cw of cs.carriageways) {
    const strips: { from: number; to: number; near: boolean }[] = [
      { from: 0, to: cs.nearStrip, near: true },
      { from: cs.W0 - cs.offStrip, to: cs.W0, near: false },
    ];
    for (const st of strips) {
      const w = st.to - st.from;
      if (w < BAND_SPEC.minStrip) continue;
      const a = cs.at(cw, st.from), b = cs.at(cw, st.to);
      add(w >= BAND_SPEC.shoulderFrom ? 'shoulder' : 'strip', 'paved', minus(visible, sideZone(cw, st.near)),
        (s) => Math.min(a(s), b(s)), (s) => Math.max(a(s), b(s)));
    }
  }

  // The central reserve, between the carriageways' inner edges (it narrows away where a dual becomes single).
  if (p.dual) {
    const inner = (s: number) => Math.max(0, cs.prof(s).offset - cs.prof(s).width / 2);
    const ivs = minus(visible, zones.inner);
    const surface = reserveSurface(road);
    for (const { iv: [a, b], structure } of structured(ivs)) {
      const ring = ribbon(a, b, (s) => -inner(s), inner);
      if (ring) out.bands.push({ kind: 'reserve', surface: structure === 'bridge' ? 'paved' : surface, ring, structure });
    }
    if (hasReserveBarrier(road)) {
      const wideEnough = (s: number) => 2 * inner(s) >= BAND_SPEC.barrierMinReserve;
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

  // Grass verges outside each carriageway (not on bridges).
  const verge = vergeWidth(road);
  if (verge > 0) {
    for (const cw of cs.carriageways) {
      // Outer edge of carriageway cw on its nearside, and (single roads) the far side.
      const near = cs.at(cw, 0);
      const sign = cw === -1 ? -1 : 1;
      add('verge', 'grass', [[0, L]], (s) => (sign > 0 ? near(s) : near(s) - verge), (s) => (sign > 0 ? near(s) + verge : near(s)), false);
      if (cw === 0) {
        const far = cs.at(0, cs.W0);
        add('verge', 'grass', [[0, L]], (s) => far(s) - verge, far, false);
      }
    }
  }
  return out;
}
