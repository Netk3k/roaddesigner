import { OSM_ROAD_CLASS_WIDTHS, mapColour } from '../osmRoadClasses';
import { createLocalProjection, type LocalProjection } from '../geometry/projection';
import {
  add, angleOf, arc, cross, dist, norm, perp, pointAt, nearestOnLine, scale, sub, type XY,
} from '../geometry/polyline';
import type { Junction, LngLat, Road } from '../types';
import { reserveWidth } from '../roadPresets';
import { roadGeometry } from './roadGeometry';
import { laneUnit } from './laneLayout';

/** One road leaving the junction, in local metres around the junction centre. */
export interface JunctionArm {
  id: string;
  /** Unit vector pointing away from the junction. */
  dir: XY;
  halfWidth: number;
  /** Usable straight-ish length available for kerb returns (m). */
  length: number;
  roadClass: string;
  colour: string;
  label: string;
  roadId?: string;
  /** Central reserve width of a designed dual carriageway (0 otherwise). */
  medianWidth: number;
  osm: boolean;
  /** Traffic can come into the junction along this arm (false: a one-way road leading away). */
  inbound: boolean;
  /** Traffic can leave the junction along this arm (false: a one-way road leading in). */
  outbound: boolean;
}

export interface CornerInfo {
  key: string;
  armA: JunctionArm;
  armB: JunctionArm;
  radius: number;
  maxRadius: number;
}

export interface JunctionShapes {
  /**
   * Paved areas, drawn under road surfaces (kerb returns, flares) or, with
   * `onTop`, over them (the roundabout circulatory carriageway, which roads
   * running into the junction must not show through).
   */
  fills: { ring: XY[]; roadClass: string; colour: string; onTop?: boolean; hole?: XY[] }[];
  /** Breaks in a dual carriageway's central reserve where other roads cross it. */
  medianGaps: { line: XY[]; roadClass: string; colour: string; medianWidth: number }[];
  /** Kerb lines, drawn with the road casings. */
  kerbs: XY[][];
  /** Raised/painted central islands, drawn above the road surfaces. */
  islands: { ring: XY[]; painted: boolean }[];
  islandKerbs: XY[][];
  markings: { line: XY[]; kind: 'giveway' | 'stop' }[];
  /**
   * Traffic signal heads (signal junctions): one at the nearside of each
   * approach at its stop line, and one on the central reserve of a dual
   * carriageway. `arm` is the approach it controls.
   */
  signals: { at: XY; arm: string }[];
  corners: CornerInfo[];
  arms: JunctionArm[];
}

/** Rank used to decide major/minor arms and junction colours. */
export const classRank = (c: string) => OSM_ROAD_CLASS_WIDTHS[c]?.rank ?? 0;

export function defaultCornerRadius(roadClass: string): number {
  return ({ motorway: 15, trunk: 15, primary: 12, secondary: 10, tertiary: 8, minor: 6, service: 4 } as Record<string, number>)[roadClass] ?? 6;
}

/** How close (m) a road must pass to the junction point to join it. */
export const connectTolerance = (halfWidth: number) => Math.max(2, halfWidth * 0.75);

export const isRoundabout = (j: Pick<Junction, 'control'>) => j.control === 'roundabout' || j.control === 'mini-roundabout';

/** A roundabout carried over the roads beneath (bridge level): only roads that end at it join it. */
export const isOverhead = (j: Pick<Junction, 'control' | 'overhead'>) => j.control === 'roundabout' && !!j.overhead;

/**
 * How close (m) a road must pass to a junction's centre to join it: near the
 * point for a priority or signal junction, anywhere across a roundabout (every
 * road that runs through the circle becomes an arm).
 */
export const joinReach = (j: Pick<Junction, 'control' | 'roundaboutRadius'>, halfWidth: number) =>
  isRoundabout(j) ? Math.max(connectTolerance(halfWidth), j.roundaboutRadius) : connectTolerance(halfWidth);

/**
 * Which way an arm leaves the junction (unit vector from the centre at [0, 0]):
 * from where the line, followed from `along` in direction `sign`, first gets
 * `reach` metres from the centre (where it crosses a roundabout's edge), or
 * `probe` metres along it, whichever comes later, so a road running through a
 * roundabout off-centre points at where it really meets the circle.
 */
export function armDirection(xy: XY[], cum: number[], along: number, sign: 1 | -1, room: number, reach: number, probe: number): XY {
  let d = Math.min(probe, room);
  for (let t = 1; t <= room; t += 1) {
    const q = pointAt(xy, along + sign * t, cum).point;
    if (Math.hypot(q[0], q[1]) >= reach) { d = Math.max(d, Math.min(t, room)); break; }
  }
  return norm(pointAt(xy, along + sign * d, cum).point);
}

/** Bearing (deg, clockwise from north) → local unit vector (x east, y north). */
export const bearingToDir = (b: number): XY => [Math.sin((b * Math.PI) / 180), Math.cos((b * Math.PI) / 180)];
export const dirToBearing = (d: XY) => ((Math.atan2(d[0], d[1]) * 180) / Math.PI + 360) % 360;

/** Lon/lat bounding box of each road's centreline (by control points, like its geometry). */
const boxCache = new WeakMap<LngLat[], { curved: boolean; box: [number, number, number, number] }>();

function roadBox(road: Road): [number, number, number, number] {
  const hit = boxCache.get(road.controlPoints);
  if (hit && hit.curved === road.properties.curved) return hit.box;
  const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of roadGeometry(road).line) {
    if (x < box[0]) box[0] = x;
    if (y < box[1]) box[1] = y;
    if (x > box[2]) box[2] = x;
    if (y > box[3]) box[3] = y;
  }
  boxCache.set(road.controlPoints, { curved: road.properties.curved, box });
  return box;
}

/**
 * The roads that pass within `metres` of a point (by bounding box: a quick
 * filter before the exact test, so a junction only looks at roads near it).
 */
export function roadsNear(at: LngLat, roads: Road[], metres = 60): Road[] {
  return roadsInBox([at[0], at[1], at[0], at[1]], roads, metres);
}

/** The roads whose bounding box comes within `metres` of a lon/lat box [west, south, east, north]. */
export function roadsInBox(box: [number, number, number, number], roads: Road[], metres = 20): Road[] {
  const dLat = metres / 111320, dLng = dLat / Math.max(0.05, Math.cos((((box[1] + box[3]) / 2) * Math.PI) / 180));
  const w = box[0] - dLng, s = box[1] - dLat, e = box[2] + dLng, n = box[3] + dLat;
  const hit = (r: Road) => {
    const b = roadBox(r);
    return b[0] <= e && b[2] >= w && b[1] <= n && b[3] >= s;
  };
  const index = roadIndex(roads);
  if (!index) return roads.filter(hit);
  // Candidates from the grid cells the box covers, back in the list's order.
  const found = new Set<number>(index.big);
  const x0 = Math.floor(w / INDEX_CELL), x1 = Math.floor(e / INDEX_CELL), y0 = Math.floor(s / INDEX_CELL), y1 = Math.floor(n / INDEX_CELL);
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > 400) return roads.filter(hit);
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (const i of index.cells.get(x * 100003 + y) ?? []) found.add(i);
  return [...found].sort((a, b) => a - b).map((i) => roads[i]).filter(hit);
}

/**
 * A grid of the roads' bounding boxes, for long road lists that are searched
 * more than once (the design's roads, while the map and the markings are
 * built): each search then looks at the roads in a few cells instead of all.
 * A list is only indexed the second time it is searched, so one-off lists
 * cost nothing extra.
 */
const INDEX_CELL = 0.002; // degrees: about 220 m north–south
const roadIndexes = new WeakMap<Road[], { cells: Map<number, number[]>; big: number[] } | null>();
function roadIndex(roads: Road[]): { cells: Map<number, number[]>; big: number[] } | null {
  if (roads.length < 48) return null;
  if (!roadIndexes.has(roads)) { roadIndexes.set(roads, null); return null; }
  const have = roadIndexes.get(roads);
  if (have) return have;
  const cells = new Map<number, number[]>();
  const big: number[] = [];
  roads.forEach((r, i) => {
    const b = roadBox(r);
    const x0 = Math.floor(b[0] / INDEX_CELL), x1 = Math.floor(b[2] / INDEX_CELL), y0 = Math.floor(b[1] / INDEX_CELL), y1 = Math.floor(b[3] / INDEX_CELL);
    // (A very long road goes on a list every search looks at.)
    if (!Number.isFinite(x0) || (x1 - x0 + 1) * (y1 - y0 + 1) > 200) { big.push(i); return; }
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      const k = x * 100003 + y;
      const list = cells.get(k);
      if (list) list.push(i); else cells.set(k, [i]);
    }
  });
  const index = { cells, big };
  roadIndexes.set(roads, index);
  return index;
}

/** Arms of a junction from the designed roads passing through it plus captured real-world arms. */
export function junctionArms(j: Junction, roads: Road[], proj = createLocalProjection(j.position)): JunctionArm[] {
  const arms: JunctionArm[] = [];
  const overhead = isOverhead(j);
  for (const road of roadsNear(j.position, roads)) {
    const g = roadGeometry(road, proj);
    if (g.length < 1) continue;
    const half = road.properties.width / 2;
    const near = nearestOnLine(g.xy, [0, 0], g.cum);
    const reach = joinReach(j, half);
    if (near.offset > reach) continue;
    // An overhead roundabout joins only the roads that end at it: the road beneath passes under.
    if (overhead && Math.min(near.along, g.length - near.along) > reach) continue;
    const base = {
      halfWidth: half, roadClass: road.properties.roadClass, colour: road.properties.colour,
      label: road.properties.name || road.properties.ref || 'Unnamed road', roadId: road.id, osm: false,
      medianWidth: reserveWidth(road.properties),
    };
    // A one-way road (one way in its drawing direction) runs away from the junction on its forward arm.
    const oneway = road.properties.oneway && !road.properties.dual;
    // Direction of the road where it leaves the junction (close in, so a road
    // that curves away right after the junction still gets the right angle).
    const probe = (d: number) => Math.max(Math.min(d, Math.max(half * 2, 8)), 0.5);
    const fwdLen = g.length - near.along;
    const backLen = near.along;
    // (Across a roundabout: where the road meets the circle.)
    const ring = isRoundabout(j) ? j.roundaboutRadius : 0;
    if (fwdLen > 1) {
      const dir = armDirection(g.xy, g.cum, near.along, 1, fwdLen, ring, probe(fwdLen));
      arms.push({ ...base, id: `${road.id}:f`, dir, length: fwdLen, inbound: !oneway, outbound: true });
    }
    if (backLen > 1) {
      const dir = armDirection(g.xy, g.cum, near.along, -1, backLen, ring, probe(backLen));
      arms.push({ ...base, id: `${road.id}:b`, dir, length: backLen, inbound: true, outbound: !oneway });
    }
  }
  for (const a of overhead ? [] : j.osmArms) {
    arms.push({
      id: a.id, dir: bearingToDir(a.bearing), halfWidth: a.width / 2, length: a.length, roadClass: a.roadClass,
      colour: '#ffffff', label: a.name || `Existing ${a.roadClass} road`, osm: true, medianWidth: 0, inbound: true, outbound: true,
    });
  }
  const kept = arms
    .filter((a) => !j.excludedArms.includes(a.id))
    .sort((a, b) => angleOf(a.dir) - angleOf(b.dir));
  // A ghost island widens the main road through the junction by a lane.
  const ghost = ghostRoadId(j, kept, roads);
  if (ghost) {
    const road = roads.find((r) => r.id === ghost)!;
    const extra = laneUnit(road.properties) / 2;
    for (const a of kept) if (a.roadId === ghost) a.halfWidth += extra;
  }
  return kept;
}

/**
 * The road a junction's ghost island is on: the main road, a single two-way
 * carriageway that runs through the junction (both its arms), at a priority
 * junction with a ghost island and at least one side road.
 */
export function ghostRoadId(j: Junction, arms: JunctionArm[], roads: Road[]): string | null {
  if (!j.ghostIsland || j.control !== 'priority' || arms.length < 3) return null;
  const top = Math.max(...arms.map((a) => classRank(a.roadClass)));
  for (const a of arms) {
    if (!a.roadId || !a.id.endsWith(':f') || classRank(a.roadClass) < top) continue;
    if (!arms.some((b) => b.id === `${a.roadId}:b`)) continue;
    const road = roads.find((r) => r.id === a.roadId);
    if (road && !road.properties.dual && !road.properties.oneway) return road.id;
  }
  return null;
}

const TWO_PI = Math.PI * 2;

const majorOf = (arms: JunctionArm[]) => arms.reduce((m, a) => (classRank(a.roadClass) > classRank(m.roadClass) ? a : m), arms[0]);

/**
 * Build the paved shape of a junction in local metres (centre = [0, 0]).
 *
 * Priority / signal junctions join plainly, the way the base map draws real
 * junctions: the roads overlap, and only the central reserve of a dual
 * carriageway is opened across side roads (plus optional markings).
 * Roundabouts get a circulatory carriageway and a central island; the arms
 * run straight into the ring.
 */
export function buildJunctionShapes(j: Junction, arms: JunctionArm[]): JunctionShapes {
  const shapes: JunctionShapes = { fills: [], kerbs: [], islands: [], islandKerbs: [], markings: [], medianGaps: [], corners: [], signals: [], arms };
  if (arms.length < 2 && j.control !== 'roundabout') return shapes;
  const C: XY = [0, 0];
  const major = arms.length ? majorOf(arms) : null;

  if (j.control === 'roundabout') {
    const R = Math.max(j.roundaboutRadius, (major?.halfWidth ?? 4) + 4);
    const island = Math.min(j.islandRadius, R - 4);
    const ringClass = j.ringClass ?? major?.roadClass ?? 'minor';
    const colour = j.ringClass && j.ringClass !== major?.roadClass ? mapColour(j.ringClass) : major?.colour ?? mapColour(ringClass);
    // An open middle: the ring is a band round it, and whatever is beneath shows through.
    const open = j.island === 'open' && island > 0.5;
    shapes.fills.push({ ring: closed(arc(C, R, 0, TWO_PI)), roadClass: ringClass, colour, onTop: true, ...(open ? { hole: closed(arc(C, island, 0, TWO_PI)).reverse() } : {}) });
    shapes.kerbs.push(arc(C, R, 0, TWO_PI));
    // (No entry/exit flares: the arms simply run into the ring, which is drawn over them.)
    for (const arm of arms) {
      if (j.markings) shapes.markings.push({ line: acrossArm(arm, R + 0.5), kind: 'giveway' });
    }
    if (island > 0.5) {
      const ring = closed(arc(C, island, 0, TWO_PI));
      if (!open) shapes.islands.push({ ring, painted: false });
      shapes.islandKerbs.push(ring);
    }
    return shapes;
  }

  // Priority / signal junctions join "vanilla", like the base map: the roads
  // simply overlap (all casings are drawn beneath all road fills), with no
  // kerb-return fillets at the corners.

  // Dual carriageways passing through: open the central reserve across the side roads.
  for (const a of arms) {
    if (a.medianWidth <= 0 || !a.id.endsWith(':f')) continue;
    const back = arms.find((b) => b.id === `${a.roadId}:b`);
    if (!back) continue;
    let reach = 0;
    for (const o of arms) {
      if (o.roadId === a.roadId) continue;
      const sin = Math.abs(cross(a.dir, o.dir));
      if (sin < 0.2) continue;
      reach = Math.max(reach, o.halfWidth / sin + 2.5);
    }
    if (reach === 0) continue;
    const ext = (arm: JunctionArm) => scale(arm.dir, Math.min(reach, arm.length));
    shapes.medianGaps.push({ line: [ext(back), C, ext(a)], roadClass: a.roadClass, colour: a.colour, medianWidth: a.medianWidth });
  }

  if (j.control === 'mini-roundabout') {
    const r = Math.min(2, Math.max(1, j.islandRadius));
    shapes.islands.push({ ring: closed(arc(C, r, 0, TWO_PI)), painted: true });
  }

  // Signal heads face the traffic coming in on each arm, on its nearside (traffic keeps left) at the stop line.
  if (j.control === 'signals') {
    for (const arm of arms) {
      if (!arm.inbound) continue;
      const d = stopLineDistance(arm, arms);
      const c = scale(arm.dir, d), near = scale(perp(arm.dir), -1);
      shapes.signals.push({ at: add(c, scale(near, arm.halfWidth + 0.8)), arm: arm.id });
      if (arm.medianWidth > 1.5) shapes.signals.push({ at: add(c, scale(near, arm.medianWidth / 2 - 0.4)), arm: arm.id });
    }
  }

  if (j.markings && arms.length >= 2) {
    const topRank = classRank(major!.roadClass);
    for (const arm of arms) {
      const isMinor = classRank(arm.roadClass) < topRank;
      const controlled = j.control === 'signals' || j.control === 'mini-roundabout' || isMinor;
      if (!controlled) continue;
      const d = stopLineDistance(arm, arms);
      shapes.markings.push({ line: acrossArm(arm, d), kind: j.control === 'signals' ? 'stop' : 'giveway' });
    }
  }
  return shapes;
}

/** Distance from the centre at which an approach clears the other roads. */
export function stopLineDistance(arm: JunctionArm, arms: JunctionArm[]): number {
  let d = 2;
  for (const o of arms) {
    if (o === arm) continue;
    const sin = Math.abs(cross(arm.dir, o.dir));
    if (sin < 0.2) continue;
    d = Math.max(d, o.halfWidth / sin + arm.halfWidth * Math.abs(arm.dir[0] * o.dir[0] + arm.dir[1] * o.dir[1]) / sin);
  }
  return Math.min(d + 1.5, Math.max(2, arm.length - 1));
}

function acrossArm(arm: JunctionArm, d: number): XY[] {
  const c = scale(arm.dir, d);
  const n = scale(perp(arm.dir), arm.halfWidth - 0.3);
  return [sub(c, n), add(c, n)];
}

function closed(ring: XY[]): XY[] {
  const first = ring[0], last = ring[ring.length - 1];
  return dist(first, last) < 1e-9 ? ring : [...ring, first];
}

/** Shapes in lon/lat for rendering. */
/** Shapes of each junction, kept while the junction and the roads near it are unchanged. */
const shapeCache = new WeakMap<Junction, { near: Road[]; result: { shapes: JunctionShapes; proj: LocalProjection; toLL: (xy: XY) => LngLat } }>();

export function junctionShapesLngLat(j: Junction, roads: Road[]): { shapes: JunctionShapes; proj: LocalProjection; toLL: (xy: XY) => LngLat } {
  const near = roadsNear(j.position, roads);
  const hit = shapeCache.get(j);
  if (hit && hit.near.length === near.length && hit.near.every((r, i) => r === near[i])) return hit.result;
  const proj = createLocalProjection(j.position);
  const shapes = buildJunctionShapes(j, junctionArms(j, near, proj));
  const result = { shapes, proj, toLL: proj.toLngLat };
  shapeCache.set(j, { near, result });
  return result;
}
