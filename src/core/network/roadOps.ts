import { newId } from '../id';
import { mergeIntervals, complement, pointAt, crossings as lineCrossings, type Interval, type XY } from '../geometry/polyline';
import type { DesignDocument, LaneChange, LngLat, Road, StructureSpan } from '../types';
import { controlPointDistances, roadGeometry } from './roadGeometry';

/**
 * Remove distance intervals (metres along the rendered centreline) from a road.
 * Returns the remaining pieces as roads: the first keeps the original id, the
 * others get new ids. Original control points inside each piece are kept so a
 * curved road keeps its shape; cut ends become new control points.
 */
export function removeRoadIntervals(road: Road, intervals: Interval[], minPiece = 1): Road[] {
  const g = roadGeometry(road);
  const removed = mergeIntervals(intervals.map(([a, b]) => [Math.max(0, a), Math.min(g.length, b)] as Interval));
  if (!removed.length) return [road];
  const keep = complement(removed, g.length, minPiece);
  const cpAlong = controlPointDistances(road, g);
  const eps = 0.25;
  return keep.map(([a, b], i) => {
    const start = g.proj.toLngLat(pointAt(g.xy, a, g.cum).point);
    const end = g.proj.toLngLat(pointAt(g.xy, b, g.cum).point);
    const inner = road.controlPoints.filter((_, k) => cpAlong[k] > a + eps && cpAlong[k] < b - eps);
    const startsAtOriginal = a <= eps;
    const endsAtOriginal = b >= g.length - eps;
    const controlPoints: LngLat[] = [
      startsAtOriginal ? road.controlPoints[0] : start,
      ...inner,
      endsAtOriginal ? road.controlPoints[road.controlPoints.length - 1] : end,
    ];
    return {
      id: i === 0 ? road.id : newId('road'),
      controlPoints,
      properties: { ...road.properties },
      structures: shiftSpans(road.structures, a, b),
      ...withLaneChanges(road.laneChanges, a, b),
      ...withJoins(road.joins, a <= 0.25, b >= g.length - 0.25),
    };
  });
}

function shiftSpans(spans: StructureSpan[], a: number, b: number): StructureSpan[] {
  return spans
    .map((s) => ({ ...s, from: Math.max(s.from, a) - a, to: Math.min(s.to, b) - a }))
    .filter((s) => s.to - s.from > 0.5)
    .map((s, i) => ({ ...s, id: i === 0 ? s.id : newId('span') }));
}

/** Joins onto real roads at the ends a piece keeps. */
function withJoins(joins: Road['joins'], start: boolean, end: boolean): Pick<Road, 'joins'> {
  const kept = { ...(start && joins?.start ? { start: joins.start } : {}), ...(end && joins?.end ? { end: joins.end } : {}) };
  return kept.start || kept.end ? { joins: kept } : {};
}

/** Lane changes that lie wholly inside the piece [a, b] of a road, measured from its start. */
function withLaneChanges(changes: LaneChange[] | undefined, a: number, b: number): Pick<Road, 'laneChanges'> {
  const kept = (changes ?? [])
    .filter((c) => {
      const from = c.dir === 'forward' ? c.at : c.at - c.taper, to = c.dir === 'forward' ? c.at + c.taper : c.at;
      return from >= a - 0.5 && to <= b + 0.5;
    })
    .map((c) => ({ ...c, at: c.at - a }));
  return kept.length ? { laneChanges: kept } : {};
}

/**
 * The same road drawn the other way: a one-way road's traffic then runs the
 * other way. Bridges and tunnels stay where they are.
 */
export function reverseRoad(road: Road): Road {
  const length = roadGeometry(road).length;
  return {
    ...road,
    controlPoints: road.controlPoints.slice().reverse(),
    structures: road.structures
      .map((s) => ({ ...s, from: Math.max(0, length - s.to), to: Math.min(length, length - s.from) }))
      .reverse(),
    ...(road.joins ? { joins: { ...(road.joins.end ? { start: road.joins.end } : {}), ...(road.joins.start ? { end: road.joins.start } : {}) } } : {}),
    // Lane changes stay where they are: each direction's become the other's. (A one-way road's
    // traffic itself turns round, so its changes keep their place and still face its traffic.)
    ...(road.laneChanges?.length ? {
      laneChanges: road.laneChanges.map((c) => (road.properties.oneway && !road.properties.dual
        ? { ...c, at: Math.max(0, length - c.at - c.taper) }
        : { ...c, dir: c.dir === 'forward' ? 'backward' as const : 'forward' as const, at: length - c.at })),
    } : {}),
  };
}

/**
 * Reverse a road in a design: its junction arms swap ends (`id:f` ↔ `id:b`),
 * so turn bans, excluded arms and signal timings keep meaning the same arm.
 */
export function reverseRoadInDocument(doc: DesignDocument, id: string): DesignDocument {
  const road = doc.roads.find((r) => r.id === id);
  if (!road) return doc;
  const f = `${id}:f`, b = `${id}:b`;
  const swap = (arm: string) => (arm === f ? b : arm === b ? f : arm);
  const mentions = (arm: string) => arm === f || arm === b;
  return {
    ...doc,
    roads: doc.roads.map((r) => (r.id === id ? reverseRoad(r) : r)),
    junctions: doc.junctions.map((j) => {
      const keys = [...j.excludedArms, ...(j.bannedTurns ?? []).flatMap((t) => t.split('>')), ...Object.keys(j.signals?.green ?? {})];
      if (!keys.some(mentions)) return j;
      return {
        ...j,
        excludedArms: j.excludedArms.map(swap),
        bannedTurns: j.bannedTurns?.map((t) => t.split('>').map(swap).join('>')),
        signals: j.signals && { ...j.signals, green: Object.fromEntries(Object.entries(j.signals.green).map(([k, v]) => [swap(k), v])) },
      };
    }),
  };
}

export function moveControlPoint(road: Road, index: number, p: LngLat): Road {
  const controlPoints = road.controlPoints.slice();
  controlPoints[index] = p;
  return { ...road, controlPoints };
}

/** Insert a control point before `index`. */
export function insertControlPoint(road: Road, index: number, p: LngLat): Road {
  const controlPoints = road.controlPoints.slice();
  controlPoints.splice(index, 0, p);
  return { ...road, controlPoints };
}

export function removeControlPoint(road: Road, index: number): Road {
  if (road.controlPoints.length <= 2) return road;
  return { ...road, controlPoints: road.controlPoints.filter((_, i) => i !== index) };
}

export function translateRoad(road: Road, dLng: number, dLat: number): Road {
  return { ...road, controlPoints: road.controlPoints.map(([x, y]) => [x + dLng, y + dLat] as LngLat) };
}

/** Index at which a new control point at distance `along` belongs. */
export function insertionIndex(road: Road, along: number): number {
  const d = controlPointDistances(road);
  let i = 1;
  while (i < d.length && d[i] < along) i++;
  return i;
}

/** Add a structure span, merging it with overlapping spans of the same kind. */
export function addStructure(road: Road, kind: StructureSpan['kind'], from: number, to: number): Road {
  const length = roadGeometry(road).length;
  const a = Math.max(0, Math.min(from, to));
  const b = Math.min(length, Math.max(from, to));
  if (b - a < 1) return road;
  const same = road.structures.filter((s) => s.kind === kind);
  const other = road.structures.filter((s) => s.kind !== kind);
  const merged = mergeIntervals([...same.map((s) => [s.from, s.to] as Interval), [a, b]]);
  return {
    ...road,
    structures: [
      ...other,
      ...merged.map(([f, t], i) => ({ id: same[i]?.id ?? newId('span'), kind, from: round2(f), to: round2(t) })),
    ].sort((x, y) => x.from - y.from),
  };
}

const round2 = (v: number) => Math.round(v * 100) / 100;

export interface CrossingTarget {
  id: string;
  line: LngLat[];
  width: number;
  /** 'custom' = designed road, 'osm' = real-world road. */
  source: 'custom' | 'osm';
  /** Already on a different level (bridge/tunnel) – no conflict. */
  separated?: boolean;
}

export interface RoadCrossing {
  along: number;
  point: LngLat;
  target: CrossingTarget;
  /** Length of road needed to clear the other road at this angle (m). */
  clearance: number;
}

/** Where a road crosses other roads (ignoring shared end points). */
export function findCrossings(road: Road, targets: CrossingTarget[]): RoadCrossing[] {
  const g = roadGeometry(road);
  const out: RoadCrossing[] = [];
  for (const t of targets) {
    if (t.separated || t.line.length < 2) continue;
    const txy: XY[] = t.line.map(g.proj.toLocal);
    for (const c of lineCrossings(g.xy, txy)) {
      if (c.alongA < 2 || c.alongA > g.length - 2) continue; // touching at an end = connection, not a crossing
      const sin = Math.max(Math.sin(c.angle), 0.35);
      out.push({
        along: c.alongA,
        point: g.proj.toLngLat(c.point),
        target: t,
        clearance: t.width / sin + road.properties.width / Math.tan(Math.max(c.angle, 0.35)),
      });
    }
  }
  return out.sort((a, b) => a.along - b.along);
}

/** Bridge (or tunnel) spans that carry the road over every crossing, with approaches. */
export function structuresForCrossings(road: Road, found: RoadCrossing[], kind: StructureSpan['kind'], approach = 6): Road {
  let r = road;
  for (const c of found) {
    const half = c.clearance / 2 + approach;
    r = addStructure(r, kind, c.along - half, c.along + half);
  }
  return r;
}
