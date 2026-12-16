import { carriagewayWidth, reserveWidth } from '../roadPresets';
import type { LaneChange, Road, RoadProperties } from '../types';
import type { RoadTapers } from './roadBlend';
import { roadGeometry } from './roadGeometry';

/**
 * Lanes along a road: how many each direction of travel has at a distance
 * along it, with the lanes gained and dropped part-way (`Road.laneChanges`).
 * Over a change's taper the count is fractional (the road widens or narrows
 * smoothly); a dropped lane is never the last one.
 */

export const MAX_LANES_PER_DIR = 8;
/** Shortest taper (m). */
export const MIN_TAPER = 5;

/** One lane change as the traffic meets it: over [from, to] along the road, n0 lanes become n1. */
export interface LaneZone {
  change: LaneChange;
  from: number;
  to: number;
  n0: number;
  n1: number;
}

export interface DirLanes {
  /** Lanes where this traffic starts (the road's own lane count). */
  base: number;
  /** In the order the traffic meets them. */
  zones: LaneZone[];
  /** Lanes at a distance along (fractional inside a taper). */
  at: (s: number) => number;
  /** Whole lanes at a distance along (the count changes half-way along each taper). */
  whole: (s: number) => number;
}

export interface LaneLayout {
  /** Traffic in the drawing direction. */
  fwd: DirLanes;
  /** Traffic against it (null for a one-way road). */
  back: DirLanes | null;
  /** Width of a lane (m), as drawn. */
  lw: number;
}

const smooth = (x: number) => x * x * (3 - 2 * x);
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** Lanes of each direction where its traffic starts. Two-way roads with an odd count have the extra lane against the drawing direction. */
export function baseLanes(p: Pick<RoadProperties, 'lanes' | 'dual' | 'oneway'>): { fwd: number; back: number } {
  if (p.dual) { const n = Math.max(1, Math.round(p.lanes / 2)); return { fwd: n, back: n }; }
  const n = Math.max(1, Math.round(p.lanes));
  if (p.oneway) return { fwd: n, back: 0 };
  if (n < 2) return { fwd: n / 2, back: n / 2 };
  const fwd = Math.floor(n / 2);
  return { fwd, back: n - fwd };
}

/** Running lanes across one carriageway (a dual road's) or the whole road. */
export const lanesAcross = (p: Pick<RoadProperties, 'lanes' | 'dual' | 'oneway'>) => {
  const b = baseLanes(p);
  return p.dual ? b.fwd : b.fwd + b.back;
};

/** Width of one lane as drawn: the lane width, or less when the road is set narrower than its lanes. */
export const laneUnit = (p: RoadProperties) => Math.min(p.laneWidth, carriagewayWidth(p) / lanesAcross(p));

/** Whether lanes can be added or dropped on this road (single-track roads have no lanes to change). */
export const canChangeLanes = (p: RoadProperties) => p.dual || p.oneway || Math.round(p.lanes) >= 2;

function dirLanes(base: number, changes: LaneChange[], forward: boolean): DirLanes {
  const ordered = changes.slice().sort((a, b) => (forward ? a.at - b.at : b.at - a.at));
  const zones: LaneZone[] = [];
  let n = base;
  for (const c of ordered) {
    const n1 = Math.min(MAX_LANES_PER_DIR, Math.max(1, n + c.delta));
    if (n1 === n) continue;
    const T = Math.max(MIN_TAPER, c.taper);
    zones.push({ change: c, from: forward ? c.at : c.at - T, to: forward ? c.at + T : c.at, n0: n, n1 });
    n = n1;
  }
  // Fraction of a zone passed at s, in the direction of travel.
  const passed = (z: LaneZone, s: number) => (forward ? (s - z.from) : (z.to - s)) / (z.to - z.from);
  return {
    base,
    zones,
    at: (s) => zones.reduce((m, z) => m + (z.n1 - z.n0) * smooth(clamp01(passed(z, s))), base),
    whole: (s) => zones.reduce((m, z) => m + (passed(z, s) >= 0.5 ? z.n1 - z.n0 : 0), base),
  };
}

/**
 * Lanes dropped (or, for traffic coming the other way, gained) where a road
 * tapers into a road with fewer lanes: the nearside lanes end one after
 * another over the taper, so the other lanes run straight on.
 */
function endDrops(road: Road, length: number, tapers: RoadTapers | undefined, own: number): { fwd: LaneChange[]; back: LaneChange[]; fwdBase?: number; backBase?: number } {
  const p = road.properties;
  const out: { fwd: LaneChange[]; back: LaneChange[]; fwdBase?: number; backBase?: number } = { fwd: [], back: [] };
  const two = p.dual || !p.oneway;
  for (const which of ['start', 'end'] as const) {
    const t = tapers?.[which];
    const target = t?.link.lanes;
    if (!t || !target || target >= own) continue;
    const k = own - target;
    const each = t.length / k;
    const at = (i: number) => (which === 'end' ? length - t.length + i * each : i * each);
    const mk = (i: number, dir: LaneChange['dir'], delta: 1 | -1): LaneChange => ({ id: `taper:${which}:${dir}:${i}`, at: dir === 'forward' ? at(i) : at(i) + each, dir, delta, side: 'nearside', taper: each });
    for (let i = 0; i < k; i++) {
      if (which === 'end') {
        // Drawing-direction traffic loses lanes towards the end; traffic the other way starts with fewer and gains them.
        out.fwd.push(mk(i, 'forward', -1));
        if (two) { out.back.push(mk(i, 'backward', 1)); out.backBase = target; }
      } else {
        out.fwdBase = target;
        out.fwd.push(mk(i, 'forward', 1));
        if (two) out.back.push(mk(i, 'backward', -1));
      }
    }
  }
  return out;
}

const memo = new WeakMap<Road, { key: string; layout: LaneLayout }>();

/**
 * Lanes of each direction along a road: its own lane changes, plus the lanes
 * that end where it tapers into a road with fewer lanes (`tapers`, from
 * `roadTapers`; their lane counts are per direction).
 */
export function laneLayout(road: Road, tapers?: RoadTapers): LaneLayout {
  const key = tapers ? `${tapers.start?.link.lanes ?? ''}|${tapers.start?.length ?? ''}|${tapers.end?.link.lanes ?? ''}|${tapers.end?.length ?? ''}` : '';
  const hit = memo.get(road);
  if (hit && hit.key === key) return hit.layout;
  const p = road.properties;
  const b = baseLanes(p);
  const changes = canChangeLanes(p) ? road.laneChanges ?? [] : [];
  const one = !p.dual && p.oneway;
  const drops = tapers && (tapers.start || tapers.end) && Number.isInteger(b.fwd) && (one || b.fwd === b.back)
    ? endDrops(road, roadGeometry(road).length, tapers, b.fwd) : { fwd: [], back: [] as LaneChange[] };
  const layout: LaneLayout = {
    fwd: dirLanes(drops.fwdBase ?? b.fwd, [...changes.filter((c) => c.dir === 'forward' || one), ...drops.fwd], true),
    back: one ? null : dirLanes(drops.backBase ?? b.back, [...changes.filter((c) => c.dir === 'backward'), ...drops.back], false),
    lw: laneUnit(p),
  };
  memo.set(road, { key, layout });
  return layout;
}

/** Whether a road has any lane change that takes effect. */
export const hasLaneChanges = (road: Road, tapers?: RoadTapers) => {
  const l = laneLayout(road, tapers);
  return l.fwd.zones.length > 0 || (l.back?.zones.length ?? 0) > 0;
};

/** All stretches where the road's width changes (lane tapers either way, ghost islands), as [from, to]. */
export const laneZoneSpans = (road: Road, tapers?: RoadTapers): [number, number][] => {
  const l = laneLayout(road, tapers);
  return [...l.fwd.zones, ...(l.back?.zones ?? [])].map((z): [number, number] => [z.from, z.to])
    .concat((tapers?.ghosts ?? []).map(ghostSpan));
};

/**
 * A ghost island where a two-way road passes a priority junction: the road
 * widens by a lane in the middle (both sides move out by half a lane), over a
 * hatched taper, a right-turn lane for each direction that has a right turn
 * (`fwd`: the drawing direction), and the junction's mouth. Distances along
 * the road (m): the junction, half its mouth, each turn lane, each taper.
 */
export interface Ghost {
  at: number;
  mouth: number;
  turn: number;
  taper: number;
  fwd: boolean;
  back: boolean;
}

export const ghostSpan = (gh: Ghost): [number, number] => [gh.at - gh.mouth - gh.turn - gh.taper, gh.at + gh.mouth + gh.turn + gh.taper];

/** How much of a ghost island's width there is at `s` (0–1, smooth over the tapers). */
export function ghostFraction(gh: Ghost, s: number): number {
  const d = Math.abs(s - gh.at) - gh.mouth - gh.turn;
  if (d <= 0) return 1;
  if (d >= gh.taper) return 0;
  return smooth(1 - d / gh.taper);
}

/** Width the ghost islands add to the middle of a road at `s` (m). */
export function ghostWidth(road: Road, tapers: RoadTapers | undefined, s: number): number {
  const gs = tapers?.ghosts;
  if (!gs?.length) return 0;
  let f = 0;
  for (const gh of gs) f = Math.max(f, ghostFraction(gh, s));
  return f * laneUnit(road.properties);
}

/** A carriageway as drawn: signed offset of its centre from the centreline (+ left of the drawing direction) and width. */
export interface Carriageway {
  offset: number;
  width: number;
}

/**
 * The road's own carriageways at a distance along (before any taper into the
 * next road): a dual road's two (drawing direction first), or the one road.
 * Each direction widens outwards from the centre line or the reserve.
 */
export function ownCarriageways(road: Road, s: number, tapers?: RoadTapers): Carriageway[] {
  const p = road.properties;
  const l = laneLayout(road, tapers);
  const W0 = carriagewayWidth(p);
  const eF = (l.fwd.at(s) - l.fwd.base) * l.lw;
  const eB = l.back ? (l.back.at(s) - l.back.base) * l.lw : 0;
  if (p.dual) {
    const r = reserveWidth(p);
    return [{ offset: r / 2 + (W0 + eF) / 2, width: W0 + eF }, { offset: -(r / 2 + (W0 + eB) / 2), width: W0 + eB }];
  }
  return [{ offset: (eF - eB) / 2, width: W0 + eF + eB + ghostWidth(road, tapers, s) }];
}

/** New lane change with sensible defaults, half-way along a road. */
export function defaultLaneChange(road: Road, length: number, id: string): LaneChange {
  const p = road.properties;
  const fast = (p.speedUnit === 'km/h' ? p.speedLimit / 1.609 : p.speedLimit) > 40;
  const taper = fast ? 100 : 50;
  return { id, at: Math.max(0, Math.round(length / 2 - taper / 2)), dir: 'forward', delta: 1, side: 'offside', taper };
}
