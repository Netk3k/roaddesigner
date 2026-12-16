import type { Map as MlMap } from 'maplibre-gl';
import { haversine } from '../core/geometry/measure';
import { newId } from '../core/id';
import { classRank, defaultCornerRadius, isOverhead, isRoundabout, junctionArms } from '../core/network/junctionGeometry';
import { brushIntervals, createOsmEdit, lineNearest, removeFromLines, restoreOsmRoad, upsertOsmEdit } from '../core/network/osmEdits';
import { roadGeometry } from '../core/network/roadGeometry';
import { upgradeOsmLine } from '../core/network/upgradeRoad';
import { addStructure, findCrossings, removeRoadIntervals, structuresForCrossings, type RoadCrossing } from '../core/network/roadOps';
import { isNumberedClass, parseRef, suggestRef } from '../core/network/roadNumbers';
import { mapColour } from '../core/osmRoadClasses';
import { ROAD_CLASS_ORDER, createRoadProperties } from '../core/roadPresets';
import type { DesignDocument, Junction, LngLat, OsmArm, Road, RoadClass } from '../core/types';
import { cumulative, nearestOnLine, type Interval } from '../core/geometry/polyline';
import { createLocalProjection } from '../core/geometry/projection';
import type { PathGroup } from '../core/network/networkPath';
import { useAppStore } from '../state/store';
import { crossingTargets, nearbyRefs, osmArmsAt, osmWayLines, type OsmHit } from './osm';
import type { SnapResult } from './tools/types';

/**
 * Design operations that need the live map (real-road geometry, local road
 * numbers). Each gathers what it needs first, then commits ONE document change
 * so a single undo reverts it completely.
 */
const store = useAppStore;
const JUNCTION_MERGE_M = 4;

export function newJunction(position: LngLat, osmArms: OsmArm[] = [], patch: Partial<Junction> = {}): Junction {
  return {
    id: newId('junction'), name: '', position, control: 'priority', cornerRadius: 8, cornerRadii: {},
    roundaboutRadius: 18, islandRadius: 9, markings: true, osmArms, excludedArms: [], ...patch,
  };
}

/** Kerb radius suited to the most important road at the junction. */
function withDefaultRadius(j: Junction, roads: Road[]): Junction {
  const arms = junctionArms(j, roads);
  const top = arms.reduce((m, a) => (classRank(a.roadClass) > classRank(m) ? a.roadClass : m), 'minor');
  return { ...j, cornerRadius: defaultCornerRadius(top), roundaboutRadius: Math.max(16, (arms[0]?.halfWidth ?? 4) * 2 + 10) };
}

/** Remove bridge/tunnel spans at a point: a junction means the roads meet at grade. */
function atGradeAt(roads: Road[], position: LngLat, radius = 12): Road[] {
  return roads.map((r) => {
    if (!r.structures.length) return r;
    const g = roadGeometry(r);
    const { offset, along } = nearestOnLine(g.xy, g.proj.toLocal(position), g.cum);
    if (offset > r.properties.width / 2 + radius) return r;
    const structures = r.structures.filter((s) => !(s.from - radius <= along && s.to + radius >= along));
    return structures.length === r.structures.length ? r : { ...r, structures };
  });
}

function existingJunctionNear(doc: DesignDocument, p: LngLat): Junction | undefined {
  return doc.junctions.find((j) => haversine(j.position, p) < JUNCTION_MERGE_M);
}

function inheritOrSuggestRef(map: MlMap, cls: RoadClass, snaps: (SnapResult | null)[], doc: DesignDocument, seed: string): string {
  for (const s of snaps) {
    if (!s?.ref) continue;
    const first = s.ref.split(';')[0].trim();
    const sameFamily = s.roadClass === cls || (['trunk', 'primary'].includes(cls) && ['trunk', 'primary'].includes(s.roadClass ?? ''));
    if (sameFamily && parseRef(first)) return first;
  }
  if (!isNumberedClass(cls)) return '';
  return suggestRef(cls, nearbyRefs(map), doc.roads.map((r) => r.properties.ref).filter(Boolean), seed);
}

/** Class of a new slip road from the roads its ends join (the highest one, motorway first). */
export function slipRoadClass(snaps: (SnapResult | null)[], fallback: RoadClass): RoadClass {
  const joined = snaps
    .map((sn) => sn?.roadClass)
    .filter((c): c is RoadClass => !!c && ROAD_CLASS_ORDER.includes(c as RoadClass));
  if (!joined.length) return fallback;
  return joined.sort((a, b) => ROAD_CLASS_ORDER.indexOf(a) - ROAD_CLASS_ORDER.indexOf(b))[0];
}

/**
 * A slip road end that joins a carriageway at a shallow angle merges into it
 * (motorways, trunk roads, dual carriageways, other slip roads) rather than
 * forming a junction with kerb returns.
 */
function mergesInto(snap: SnapResult, doc: DesignDocument): boolean {
  if (snap.ramp) return true;
  if (snap.roadClass === 'motorway' || snap.roadClass === 'trunk') return true;
  if (snap.kind === 'custom' || snap.kind === 'custom-end') {
    const r = doc.roads.find((x) => x.id === snap.targetId);
    return !!r && (r.properties.dual || r.properties.ramp);
  }
  return false;
}

export interface NewRoadInput {
  points: LngLat[];
  smooth: boolean;
  startSnap: SnapResult | null;
  endSnap: SnapResult | null;
}

/** Add a drawn road, handling crossings, end connections and road numbering. */
export async function finishNewRoad(map: MlMap, input: NewRoadInput): Promise<string | null> {
  const s = store.getState();
  if (input.points.length < 2) return null;
  const doc = s.history.present;
  const id = newId('road');
  const props = createRoadProperties(s.drawType, '', '', s.toolOptions.dual);
  props.curved = input.smooth;
  const snaps = [input.startSnap, input.endSnap];
  const points = input.points.slice();
  if (props.ramp) {
    // A slip road belongs to the road it serves: it takes that road's class
    // (motorway slips are motorway links) and has no number of its own.
    props.roadClass = slipRoadClass(snaps, props.roadClass);
    props.colour = mapColour(props.roadClass);
  } else {
    if (s.toolOptions.autoNumber) props.ref = inheritOrSuggestRef(map, props.roadClass, snaps, doc, id);
    // An ordinary road ended between the carriageways of a dual road meets it
    // at its centreline (both carriageways); ended on one carriageway, it
    // joins that one only, where it touches.
    if (input.startSnap?.dualJoin === 'both' && input.startSnap.centre) points[0] = input.startSnap.centre;
    if (input.endSnap?.dualJoin === 'both' && input.endSnap.centre) points[points.length - 1] = input.endSnap.centre;
  }
  if (props.ref) props.name = '';
  let road: Road = { id, controlPoints: points, properties: props, structures: [] };
  // Ends on a real road (a slip road merging into it, say): keep that road's line there, so
  // the end is drawn under it and stops at its edge.
  const joins: NonNullable<Road['joins']> = {};
  snaps.forEach((snap, i) => {
    if (snap?.kind === 'osm' && snap.osmLine && snap.osmLine.length >= 2 && snap.osmHalfWidth) {
      joins[i === 0 ? 'start' : 'end'] = { osmId: Number(snap.targetId), line: snap.osmLine, halfWidth: snap.osmHalfWidth };
    }
  });
  if (joins.start || joins.end) road = { ...road, joins };
  if (roadGeometry(road).length < 1) return null;

  // Crossings with other roads: bridge over, tunnel under, or junction.
  const mode = s.toolOptions.crossingMode;
  let crossings: RoadCrossing[] = [];
  if (mode !== 'none') {
    crossings = findCrossings(road, crossingTargets(map, doc, roadGeometry(road).line, id));
    crossings = crossings.filter((c, i) => !crossings.slice(0, i).some((o) => Math.abs(o.along - c.along) < 3));
    if (mode === 'bridge' || mode === 'tunnel') road = structuresForCrossings(road, crossings, mode);
  }

  // Junction positions: snapped ends (unless already a junction) and, in junction mode, crossings.
  const positions: LngLat[] = [];
  for (const snap of snaps) {
    if (!snap || snap.kind === 'junction' || !s.toolOptions.snap) continue;
    if (snap.kind === 'custom-end' && !doc.roads.some((r) => r.id === snap.targetId)) continue;
    // Slip roads merge into (or diverge from) a carriageway: no junction.
    if (props.ramp && mergesInto(snap, doc)) continue;
    // Joining one carriageway of a dual only: no junction, no gap in the reserve.
    if (snap.dualJoin === 'one') continue;
    positions.push(snap.dualJoin === 'both' && snap.centre ? snap.centre : snap.point);
  }
  if (mode === 'junction') positions.push(...crossings.map((c) => c.point));

  const arms = await Promise.all(positions.map((p) => osmArmsAt(map, doc, p)));
  store.getState().applyDoc((d) => {
    let roads = [...d.roads, road];
    const junctions = d.junctions.slice();
    positions.forEach((p, i) => {
      if (existingJunctionNear({ ...d, junctions }, p)) return;
      roads = atGradeAt(roads, p);
      junctions.push(withDefaultRadius(newJunction(p, arms[i]), roads));
    });
    return { ...d, roads, junctions };
  });
  store.getState().selectRoad(id);
  const bridges = road.structures.length;
  if (crossings.length) {
    store.getState().notify(
      mode === 'junction' ? `Created ${crossings.length} junction(s) where the road crosses others`
        : `${mode === 'bridge' ? 'Bridge' : 'Tunnel'}: ${bridges} span${bridges === 1 ? '' : 's'} where the road crosses other roads`,
    );
  }
  return id;
}

/** Create (or select) a junction at a point, capturing any real roads there. */
export async function createJunctionAt(map: MlMap, position: LngLat): Promise<string> {
  const doc = store.getState().history.present;
  const existing = existingJunctionNear(doc, position);
  if (existing) {
    store.getState().selectJunction(existing.id);
    return existing.id;
  }
  const arms = await osmArmsAt(map, doc, position);
  let created: Junction | null = null;
  store.getState().applyDoc((d) => {
    const roads = atGradeAt(d.roads, position);
    created = withDefaultRadius(newJunction(position, arms), roads);
    return { ...d, roads, junctions: [...d.junctions, created] };
  });
  const j = created as Junction | null;
  if (!j) return '';
  store.getState().selectJunction(j.id);
  const n = junctionArms(j, store.getState().history.present.roads).length;
  if (n < 2) store.getState().notify('Junction created – connect at least two roads to it to shape the kerbs.', 'info');
  return j.id;
}

/**
 * A roundabout joins every real road that runs across its circle: capture
 * them as arms (after it is made a roundabout or its size changes). Arm ids
 * come from the real road, so excluded arms stay excluded.
 */
const captureTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** captureRoundaboutArms once the size has stopped changing (typing or dragging a value). */
export function scheduleRoundaboutArms(map: MlMap, junctionId: string, delay = 300): void {
  clearTimeout(captureTimers.get(junctionId));
  captureTimers.set(junctionId, setTimeout(() => { captureTimers.delete(junctionId); void captureRoundaboutArms(map, junctionId); }, delay));
}

export async function captureRoundaboutArms(map: MlMap, junctionId: string): Promise<void> {
  const doc = store.getState().history.present;
  const j = doc.junctions.find((x) => x.id === junctionId);
  // (An overhead roundabout doesn't join the real roads beneath it.)
  if (!j || !isRoundabout(j) || isOverhead(j)) return;
  const found = await osmArmsAt(map, doc, j.position, j.roundaboutRadius);
  const now = store.getState().history.present.junctions.find((x) => x.id === junctionId);
  if (!now || !isRoundabout(now) || isOverhead(now)) return;
  // (Nothing found: the map data isn't loaded there; keep what it had.)
  const merged = found.length ? found : now.osmArms;
  const same = merged.length === now.osmArms.length && merged.every((a, i) => {
    const b = now.osmArms[i];
    return b && a.id === b.id && Math.abs(a.bearing - b.bearing) < 0.5;
  });
  if (!same) store.getState().updateJunction(junctionId, { osmArms: merged }, 'rbArms');
}

/**
 * Place a roundabout on its own (Roundabout tool), with the tool's size.
 * At ground level every road across its circle joins it; an overhead one
 * sits on a bridge over the roads beneath, and roads drawn onto its ring
 * afterwards become its arms.
 */
export async function placeRoundabout(map: MlMap, position: LngLat): Promise<string> {
  const s = store.getState();
  const doc = s.history.present;
  const near = existingJunctionNear(doc, position);
  if (near) {
    s.selectJunction(near.id);
    s.notify('There is already a junction here – change it to a roundabout in the panel.');
    return near.id;
  }
  const o = s.toolOptions;
  const R = Math.max(6, o.roundaboutRadius);
  const island = Math.min(o.roundaboutIsland, R - 3);
  const overhead = o.roundaboutOverhead;
  const arms = overhead ? [] : await osmArmsAt(map, doc, position, R);
  let created: Junction | null = null;
  store.getState().applyDoc((d) => {
    // At ground level the roads here meet it at grade; overhead, they pass beneath.
    const roads = overhead ? d.roads : atGradeAt(d.roads, position, R);
    const base = withDefaultRadius(newJunction(position, arms), roads);
    created = {
      ...base, control: 'roundabout', roundaboutRadius: R, islandRadius: island, ...(overhead ? { overhead: true } : {}),
      ...(o.roundaboutClass !== 'auto' ? { ringClass: o.roundaboutClass } : {}),
      ...(overhead && o.roundaboutOpen ? { island: 'open' as const } : {}),
    };
    return { ...d, roads, junctions: [...d.junctions, created] };
  });
  const j = created as Junction | null;
  if (!j) return '';
  store.getState().selectJunction(j.id);
  const n = junctionArms(j, store.getState().history.present.roads).length;
  store.getState().notify(overhead
    ? 'Overhead roundabout placed – draw slip roads onto its ring to join it'
    : n ? `Roundabout placed – ${n} road arm${n === 1 ? '' : 's'} join it` : 'Roundabout placed – draw roads onto its ring to join it');
  return j.id;
}

/** Remove a whole real road (OSM way). */
export async function removeWholeOsmRoad(map: MlMap, hit: OsmHit, seed: LngLat): Promise<void> {
  const s = store.getState();
  s.setBusy('Fetching real road…');
  try {
    const way = await osmWayLines(map, s.history.present, hit.osmId, seed);
    if (!way) throw new Error('Could not load that road from the map data.');
    // Only the road that was clicked: the map data's feature can hold other, separate roads of the same kind.
    const k = lineNearest(way.lines, seed);
    const remaining = way.lines.filter((_, i) => i !== k);
    const existing = s.history.present.osmEdits.find((e) => e.osmId === hit.osmId);
    const edit = existing ? { ...existing, remaining } : { ...createOsmEdit(hit.osmId, way.attributes, way.lines), remaining };
    store.getState().applyDoc((d) => upsertOsmEdit(d, edit));
    store.getState().notify(`Removed real road ${way.attributes.name || way.attributes.ref || `(OSM way ${hit.osmId})`}`);
  } catch (e) {
    store.getState().notify((e as Error).message, 'error');
  } finally {
    store.getState().setBusy(null);
  }
}

/**
 * Upgrade a real road: the clicked line of the OSM way becomes a designed
 * road (same course, class, name, one-way direction) that replaces the real
 * one, ready to be given a new class, lanes or carriageways. One undo step.
 */
export async function upgradeOsmRoad(map: MlMap, osmId: number, at: LngLat): Promise<string | null> {
  const s = store.getState();
  s.setBusy('Fetching real road…');
  try {
    const way = await osmWayLines(map, s.history.present, osmId, at);
    if (!way || !way.lines.length) throw new Error('Could not load that road from the map data.');
    const k = lineNearest(way.lines, at);
    const id = newId('road');
    let made = '';
    store.getState().applyDoc((d) => {
      const r = upgradeOsmLine(d, way, k, id);
      made = r.id;
      return r.doc;
    });
    if (!made) throw new Error('That road is too short to upgrade.');
    store.getState().selectRoad(made);
    const name = way.attributes.name || way.attributes.ref || `OSM way ${osmId}`;
    store.getState().notify(`Upgraded ${name} – change its class, lanes or carriageways in the panel`);
    return made;
  } catch (e) {
    store.getState().notify((e as Error).message, 'error');
    return null;
  } finally {
    store.getState().setBusy(null);
  }
}

/** Brush removal over designed and real roads, as one undo step. */
export async function brushRemove(map: MlMap, centres: LngLat[], radius: number, osmHits: OsmHit[]): Promise<number> {
  const s = store.getState();
  const doc = s.history.present;
  const edits = await Promise.all(osmHits.map(async (hit) => {
    const way = await osmWayLines(map, doc, hit.osmId, centres[0]);
    if (!way) return null;
    const iv = way.lines.map((l) => brushIntervals(l, centres, radius));
    if (!iv.some((x) => x.length)) return null;
    const existing = doc.osmEdits.find((e) => e.osmId === hit.osmId);
    const base = existing ?? createOsmEdit(hit.osmId, way.attributes, way.lines);
    return { ...base, remaining: removeFromLines(way.lines, iv) };
  }));
  let changed = 0;
  store.getState().applyDoc((d) => {
    const roads: Road[] = [];
    for (const r of d.roads) {
      const g = roadGeometry(r);
      const iv = brushIntervals(g.line, centres, radius);
      if (!iv.length) { roads.push(r); continue; }
      changed++;
      roads.push(...removeRoadIntervals(r, iv));
    }
    let next: DesignDocument = changed ? { ...d, roads } : d;
    for (const e of edits) if (e) { next = upsertOsmEdit(next, e); changed++; }
    return next;
  });
  return changed;
}

/**
 * Remove a route along real roads (from section removal), possibly spanning
 * several OSM ways, as one undo step.
 */
export async function removeOsmRoute(map: MlMap, groups: PathGroup[]): Promise<number> {
  const doc = store.getState().history.present;
  const byWay = new Map<number, PathGroup[]>();
  for (const g of groups) byWay.set(g.id, [...(byWay.get(g.id) ?? []), g]);
  const edits = await Promise.all([...byWay].map(async ([osmId, gs]) => {
    const way = await osmWayLines(map, doc, osmId, gs[0].points[0]);
    if (!way) return null;
    const perLine: Interval[][] = way.lines.map(() => []);
    for (const g of gs) {
      // The line of the way that this part of the route runs along, and where.
      let best: { li: number; iv: Interval; offset: number } | null = null;
      way.lines.forEach((l, li) => {
        const proj = createLocalProjection(l[0]);
        const xy = l.map(proj.toLocal);
        const cum = cumulative(xy);
        const near = g.points.map((p) => nearestOnLine(xy, proj.toLocal(p), cum));
        const offset = Math.max(...near.map((n) => n.offset));
        const along = near.map((n) => n.along);
        if (!best || offset < best.offset) best = { li, iv: [Math.min(...along), Math.max(...along)], offset };
      });
      const b = best as { li: number; iv: Interval; offset: number } | null;
      if (b && b.offset <= 15 && b.iv[1] - b.iv[0] >= 0.5) perLine[b.li].push(b.iv);
    }
    if (!perLine.some((x) => x.length)) return null;
    const existing = doc.osmEdits.find((e) => e.osmId === osmId);
    const base = existing ?? createOsmEdit(osmId, way.attributes, way.lines);
    return { ...base, remaining: removeFromLines(way.lines, perLine) };
  }));
  let changed = 0;
  store.getState().applyDoc((d) => {
    let next = d;
    for (const e of edits) if (e) { next = upsertOsmEdit(next, e); changed++; }
    return next;
  });
  return changed;
}

export function restoreRealRoad(osmId: number): void {
  store.getState().applyDoc((d) => restoreOsmRoad(d, osmId));
}

/**
 * Turn an at-grade junction into a grade separation: the most important
 * designed road passing straight through is carried over the others on a
 * bridge and the junction is removed.
 */
export function junctionToBridge(map: MlMap, junctionId: string, kind: 'bridge' | 'tunnel' = 'bridge'): boolean {
  const s = store.getState();
  const doc = s.history.present;
  const j = doc.junctions.find((x) => x.id === junctionId);
  if (!j) return false;
  const through = doc.roads
    .map((r) => {
      const g = roadGeometry(r);
      const local = g.proj.toLocal(j.position);
      let best = Infinity, along = 0;
      for (let i = 1; i < g.xy.length; i++) {
        const [a, b] = [g.xy[i - 1], g.xy[i]];
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const l2 = dx * dx + dy * dy || 1;
        const t = Math.max(0, Math.min(1, ((local[0] - a[0]) * dx + (local[1] - a[1]) * dy) / l2));
        const d = Math.hypot(a[0] + dx * t - local[0], a[1] + dy * t - local[1]);
        if (d < best) { best = d; along = g.cum[i - 1] + Math.sqrt(l2) * t; }
      }
      const passes = best < r.properties.width / 2 + 2 && along > 10 && along < g.length - 10;
      return passes ? { road: r, along } : null;
    })
    .filter((x): x is { road: Road; along: number } => !!x)
    .sort((a, b) => classRank(b.road.properties.roadClass) - classRank(a.road.properties.roadClass));
  if (!through.length) {
    s.notify('No designed road passes straight through this junction, so there is nothing to bridge.', 'error');
    return false;
  }
  const { road, along } = through[0];
  const crossings = findCrossings(road, crossingTargets(map, doc, roadGeometry(road).line, road.id))
    .filter((c) => Math.abs(c.along - along) < 25);
  const updated = crossings.length
    ? structuresForCrossings(road, crossings, kind)
    : addStructure(road, kind, along - 20, along + 20);
  s.applyDoc((d) => ({
    ...d,
    roads: d.roads.map((r) => (r.id === road.id ? updated : r)),
    junctions: d.junctions.filter((x) => x.id !== junctionId),
  }));
  s.selectRoad(road.id);
  s.notify(`${road.properties.ref || road.properties.name || 'Road'} now ${kind === 'bridge' ? 'bridges over' : 'passes under'} the crossing.`);
  return true;
}

/** A road number for a designed road that fits the local numbering. */
export function suggestRoadRef(map: MlMap, roadId: string): string {
  const doc = store.getState().history.present;
  const road = doc.roads.find((r) => r.id === roadId);
  if (!road) return '';
  const used = doc.roads.filter((r) => r.id !== roadId).map((r) => r.properties.ref).filter(Boolean);
  const cls = isNumberedClass(road.properties.roadClass) ? road.properties.roadClass : 'secondary';
  return suggestRef(cls, nearbyRefs(map), used, `${roadId}:${Date.now()}`);
}
