/// <reference lib="webworker" />
/**
 * Traffic simulation worker: loads the real roads of the simulated area from
 * the vector tiles, builds the road graph with the user's design on top, runs
 * the traffic engine and streams vehicle poses to the map. Runs entirely off
 * the main thread, so map interaction and road editing stay smooth.
 */
import { createLocalProjection } from '../core/geometry/projection';
import type { DesignDocument } from '../core/types';
import { DensityTracker } from './engine/density';
import { DeckIndex } from './network/decks';
import { IncidentGenerator, INCIDENTS_OFF, type IncidentSettings } from './events/incidents';
import { EventManager } from './events/manager';
import type { TrafficEventDef } from './events/types';
import { placePoints } from './engine/demand';
import { TrafficEngine } from './engine/engine';
import { buildRoadGraph } from './network/build';
import { decodeTile, mergeStations, tilesBounds, tilesForBounds, type DecodedTile, type TileKey, type TileRoad, type TileStation } from './network/tiles';
import type { RoadGraph } from './network/types';
import { FLAG_BLUE, FLAG_BRAKING, FLAG_COVERED, FLAG_FIRE, FLAG_HAZARD, FLAG_RAISED, FLAG_TRIP, FLAG_TUNNEL, FRAME_STRIDE, KIND_INDEX, type DensityLineProps, type FromWorker, type LonLatBox, type ToWorker, type TrafficSettings } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

const FRAME_MS = 50;
const tileCache = new Map<string, DecodedTile>();

let engine: TrafficEngine | null = null;
/** The bridge decks in the area, to hide the vehicles passing beneath them. */
let decks: DeckIndex | null = null;
let density: DensityTracker | null = null;
let lastDensityPost = 0;
let lastLevels: Uint8Array | null = null;
/** Congestion colours are sent this often (wall-clock ms). */
const DENSITY_MS = 1000;
let settings: TrafficSettings = { speed: 1, density: 1, running: true };
let template = '';
let area: LonLatBox | null = null;
let tiles: TileKey[] = [];
let doc: DesignDocument | null = null;
let seed = 1;
let generation = 0;
let lastTick = 0;
let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
let frame: { origin: [number, number]; unit: number; toLngLat: (xy: [number, number]) => [number, number] } | null = null;
/**
 * Each drawn vehicle's pose in the last frame sent (x, y, heading, frame
 * number), by id, updated in place: the next frame interpolates from it.
 * An entry from an older frame counts as absent; stale ones are swept.
 */
let prev = new Map<number, Float64Array>();
let frameNo = 0;
const SWEEP_FRAMES = 64;
/** Approaches into designed signal junctions, and the lamps last sent for their heads. */
let signalLinks: { link: number; head: string }[] = [];
let lastSignals = '';
let lastSignalPost = 0;
/** Lamps are sent at most this often (ms): each change redraws the map. */
const SIGNALS_MS = 200;
/** False while the map is zoomed out past the sprites: skip building poses. */
let wantVehicles = true;
/** Something changed since the last frame (always true while running). */
let dirty = true;
/** Traffic events (breakdowns, …): their clocks and effects on the traffic. */
const events = new EventManager();
let eventDefs: TrafficEventDef[] = [];
let lastEventPost = 0;
const EVENTS_MS = 1000;
/** Random incidents: what the panel asked for, and the generator that times and places them. */
let incidentSettings: IncidentSettings = INCIDENTS_OFF;
let incidents = new IncidentGenerator(1);
/** Incidents sent to the map that haven't come back in the events list yet (local metres). */
let pendingIncidents: [number, number][] = [];
/** Local projection and the inner part of the area where incidents are placed. */
let viewBox: LonLatBox | null = null;
let local: { toLocal: (p: [number, number]) => [number, number]; inner: [number, number, number, number] } | null = null;

const post = (m: FromWorker, transfer: Transferable[] = []) => self.postMessage(m, transfer);

const mercX = (lng: number) => (lng + 180) / 360;
const mercY = (lat: number) => {
  const s = Math.sin((lat * Math.PI) / 180);
  return 0.5 - (0.25 * Math.log((1 + s) / (1 - s))) / Math.PI;
};

self.onmessage = (e: MessageEvent<ToWorker>) => {
  try { handle(e.data); } catch (err) { report(err); }
};

/**
 * Something went wrong in the worker: logged (once per kind), never thrown
 * out of it. A thrown error would reach the map as a stopped simulation
 * while the traffic was in fact still running.
 */
const reported = new Set<string>();
function report(err: unknown): void {
  const msg = String((err as Error)?.message ?? err);
  if (reported.has(msg)) return;
  reported.add(msg);
  console.error('Traffic simulation:', err);
}

function handle(m: ToWorker): void {
  if (m.type === 'start') {
    template = m.template;
    settings = { ...settings, ...m.settings };
    doc = m.doc;
    seed = m.seed ?? 1;
    incidents = new IncidentGenerator(seed);
    incidents.configure(incidentSettings, 0);
    tiles = tilesForBounds(...m.area);
    area = tilesBounds(tiles);
    void build(true);
  } else if (m.type === 'area') {
    const next = tilesForBounds(...m.area);
    const key = (ts: TileKey[]) => ts.map((t) => `${t.x}/${t.y}`).sort().join(',');
    if (key(next) === key(tiles)) return;
    tiles = next;
    area = tilesBounds(tiles);
    if (rebuildTimer) clearTimeout(rebuildTimer);
    void build(false, true);
  } else if (m.type === 'doc') {
    doc = m.doc;
    // Designs change in bursts (dragging, typing): rebuild once they settle.
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => void build(false), 400);
  } else if (m.type === 'settings') {
    settings = { ...settings, ...m.settings };
    engine?.setDensity(settings.density);
    dirty = true;
  } else if (m.type === 'view') {
    wantVehicles = m.vehicles;
    dirty = true;
  } else if (m.type === 'events') {
    eventDefs = m.events;
    events.setDefs(eventDefs);
    pendingIncidents = [];
    lastEventPost = 0;
    dirty = true;
  } else if (m.type === 'viewport') {
    viewBox = m.box;
  } else if (m.type === 'incidents') {
    incidentSettings = m.settings;
    incidents.configure(incidentSettings, engine?.time ?? 0);
  }
}

/**
 * (Re)build the road graph and the engine. A fresh build starts new traffic;
 * otherwise the vehicles already driving are carried over onto the new
 * network, so editing a road or panning the map doesn't reset the traffic.
 */
async function build(fresh: boolean, moved = false): Promise<void> {
  if (!area || !doc) return;
  const gen = ++generation;
  try {
    if (fresh) post({ type: 'status', state: 'loading', area });
    const roads: TileRoad[] = [];
    const found: TileStation[] = [];
    await Promise.all(tiles.map(async (t) => {
      const key = `${t.x}/${t.y}`;
      let r = tileCache.get(key);
      if (!r) {
        const url = template.replace('{z}', '14').replace('{x}', String(t.x)).replace('{y}', String(t.y));
        const res = await fetch(url);
        r = res.ok ? decodeTile(await res.arrayBuffer(), t) : { roads: [], stations: [], buildings: [], goodsAreas: [], goodsPoints: [] };
        tileCache.set(key, r);
      }
      roads.push(...r.roads);
      found.push(...r.stations);
    }));
    if (gen !== generation) return;
    if (fresh) post({ type: 'status', state: 'building', area });
    const origin: [number, number] = [(area[0] + area[2]) / 2, (area[1] + area[3]) / 2];
    const graph = buildRoadGraph({ origin, bounds: area, osmRoads: roads, doc });
    if (gen !== generation) return;
    const proj = createLocalProjection(origin);
    // Trips start and end at the buildings in the area.
    const cached = tiles.map((t) => tileCache.get(`${t.x}/${t.y}`)).filter((x): x is DecodedTile => !!x);
    const places = placePoints(cached.flatMap((c) => c.buildings), cached.flatMap((c) => c.goodsAreas), cached.flatMap((c) => c.goodsPoints), proj.toLocal);
    const next = new TrafficEngine(graph, { seed: seed++, density: settings.density, places });
    const lat0 = (origin[1] * Math.PI) / 180;
    const nextFrame: NonNullable<typeof frame> = {
      origin: [mercX(origin[0]), mercY(origin[1])],
      // Mercator units per metre at the origin.
      unit: 1 / (2 * Math.PI * 6378137 * Math.cos(lat0)),
      toLngLat: proj.toLngLat,
    };
    const old = engine, oldFrame = frame;
    if (!fresh && old && oldFrame) {
      // Vehicles held by events, and emergency vehicles, are not carried: the events put them back themselves.
      const placed = next.adopt(old.vehicles.filter((v) => !EventManager.isEventVehicle(v)).map((v) => {
        const p = old.pose(v);
        const [x, y] = proj.toLocal(oldFrame.toLngLat([p.x, p.y]));
        return { id: v.id, kind: v.kind, x, y, heading: p.heading, v: v.v };
      }));
      // Newly covered roads start with traffic too.
      if (moved && next.targetCount > 0) next.populate(Math.max(0, 0.85 - placed / next.targetCount));
      next.time = old.time;
      Object.assign(next.counters, old.counters);
      // Keep the previous poses in step with a moved frame, so nothing jumps.
      for (const [id, e] of prev) {
        if (e[3] !== frameNo) { prev.delete(id); continue; }
        const mx = oldFrame.origin[0] + e[0] * oldFrame.unit, my = oldFrame.origin[1] - e[1] * oldFrame.unit;
        e[0] = (mx - nextFrame.origin[0]) / nextFrame.unit;
        e[1] = -(my - nextFrame.origin[1]) / nextFrame.unit;
      }
    } else {
      next.populate();
      prev = new Map();
    }
    engine = next;
    decks = new DeckIndex(graph);
    frame = nextFrame;
    signalLinks = graph.links.flatMap((L) => (L.signalHead ? [{ link: L.id, head: L.signalHead }] : []));
    lastSignals = '';
    const sw = proj.toLocal([area[0], area[1]]), ne = proj.toLocal([area[2], area[3]]);
    const stations = mergeStations(found).map((st) => ({ ...st, xy: proj.toLocal(st.at) }));
    const buildingsNear = (centre: [number, number], radius: number): [number, number][][] => {
      // Building outlines within a radius (local metres), read from the tiles on demand.
      const c = proj.toLngLat(centre);
      const dLat = radius / 111320, dLng = dLat / Math.cos((c[1] * Math.PI) / 180);
      const out: [number, number][][] = [];
      for (const t of tiles) {
        for (const ring of tileCache.get(`${t.x}/${t.y}`)?.buildings ?? []) {
          if (!ring.some((p) => Math.abs(p[0] - c[0]) < dLng && Math.abs(p[1] - c[1]) < dLat)) continue;
          out.push(ring.map((p) => proj.toLocal(p)));
        }
      }
      return out;
    };
    events.attach({ engine: next, toLocal: proj.toLocal, toLngLat: proj.toLngLat, bounds: [sw[0], sw[1], ne[0], ne[1]], stations, buildingsNear });
    // Incidents happen in the middle of the area (the part the map is showing), not at its edges.
    const mx = (ne[0] - sw[0]) * 0.2, my = (ne[1] - sw[1]) * 0.2;
    local = { toLocal: proj.toLocal, inner: [sw[0] + mx, sw[1] + my, ne[0] - mx, ne[1] - my] };
    lastEventPost = 0;
    dirty = true;
    density = new DensityTracker(graph);
    density.update(next, 1);
    lastLevels = null;
    lastDensityPost = 0;
    post({ type: 'network', lines: densityLines(graph, proj.toLngLat) });
    post({ type: 'status', state: 'running', area, links: graph.links.length });
  } catch (err) {
    if (gen === generation) post({ type: 'status', state: 'error', message: String((err as Error)?.message ?? err), area: area ?? undefined });
  }
}

function tick(): void {
  try { step(); } catch (err) { report(err); }
}

function step(): void {
  const now = performance.now();
  const dt = lastTick ? Math.min(0.25, (now - lastTick) / 1000) : FRAME_MS / 1000;
  lastTick = now;
  if (!engine || !frame) return;
  if (settings.running) {
    const before = engine.time;
    engine.advance(dt * settings.speed);
    events.update(engine.time - before);
    randomIncident();
    density?.update(engine, dt * settings.speed);
    dirty = true;
  }
  postDensity(now);
  postEvents(now);
  postSignals(now);
  // Paused and nothing changed: the map already shows this frame.
  if (!dirty) return;
  dirty = false;

  const V = wantVehicles ? engine.vehicles : [];
  const scene = wantVehicles && events.size ? events.scene() : [];
  const stats = { vehicles: engine.vehicles.length, time: engine.time, arrived: engine.counters.arrived };
  const data = new Float32Array((V.length + scene.length) * FRAME_STRIDE);
  const last = frameNo++;
  const { origin, unit, toLngLat } = frame;
  for (let i = 0; i < V.length; i++) {
    const v = V[i];
    const pose = engine.poseInto(v);
    const heading = pose[2];
    const level = engine.levelOf(v);
    const covered = level >= 0 && decks!.covers(pose[0], pose[1], level);
    const [lng, lat] = toLngLat([pose[0], pose[1]]);
    // Metres east/north of the origin in the Mercator frame (exact on the map).
    const x = (mercX(lng) - origin[0]) / unit;
    const y = -(mercY(lat) - origin[1]) / unit;
    const o = i * FRAME_STRIDE;
    keep(v.id, x, y, heading, last, data, o);
    data[o + 3] = x; data[o + 4] = y; data[o + 5] = heading;
    data[o + 6] = KIND_INDEX[v.look ?? v.kind];
    data[o + 7] = v.id % 8;
    data[o + 8] = (v.acc < -1.2 || (v.v < 0.5 && v.wait > 0.3) ? FLAG_BRAKING : 0)
      | (level > 0 ? FLAG_RAISED : level < 0 ? FLAG_TUNNEL : 0)
      | (v.held ? (v.look ? FLAG_BLUE : FLAG_HAZARD) : v.siren ? FLAG_BLUE : 0)
      | (v.trip ? FLAG_TRIP : 0)
      | (covered ? FLAG_COVERED : 0);
  }
  // Event scene vehicles (on the hard shoulder, recovery trucks): drawn, not traffic.
  for (let j = 0; j < scene.length; j++) {
    const sv = scene[j];
    const [lng, lat] = toLngLat([sv.x, sv.y]);
    const x = (mercX(lng) - origin[0]) / unit;
    const y = -(mercY(lat) - origin[1]) / unit;
    const o = (V.length + j) * FRAME_STRIDE;
    keep(sv.id, x, y, sv.heading, last, data, o);
    data[o + 3] = x; data[o + 4] = y; data[o + 5] = sv.heading;
    data[o + 6] = KIND_INDEX[sv.kind];
    data[o + 7] = sv.colour;
    data[o + 8] = (sv.hazard ? FLAG_HAZARD : 0) | (sv.blue ? FLAG_BLUE : 0) | (sv.fire ? FLAG_FIRE : 0) | (sv.level > 0 ? FLAG_RAISED : sv.level < 0 ? FLAG_TUNNEL : 0)
      | (sv.kind !== 'helicopter' && sv.level >= 0 && decks!.covers(sv.x, sv.y, sv.level) ? FLAG_COVERED : 0);
  }
  if (frameNo % SWEEP_FRAMES === 0) for (const [id, e] of prev) if (e[3] !== frameNo) prev.delete(id);
  post({
    type: 'frame', data, count: V.length + scene.length, origin, unit, interval: FRAME_MS,
    stats,
  }, [data.buffer]);
}

/**
 * Write where a drawn vehicle was in the last frame (or where it is now, if it
 * wasn't drawn then) into the frame, and remember where it is now.
 */
function keep(id: number, x: number, y: number, h: number, last: number, data: Float32Array, o: number): void {
  let e = prev.get(id);
  if (!e) { e = new Float64Array(4); prev.set(id, e); }
  if (e[3] === last && last > 0) { data[o] = e[0]; data[o + 1] = e[1]; data[o + 2] = e[2]; }
  else { data[o] = x; data[o + 1] = y; data[o + 2] = h; }
  e[0] = x; e[1] = y; e[2] = h; e[3] = last + 1;
}

/** The lamps of the drawn signal heads, when any changed (a head shows the most permissive of its lanes). */
function postSignals(now: number): void {
  if (!engine || !signalLinks.length || now - lastSignalPost < SIGNALS_MS) return;
  const heads: Record<string, number> = {};
  for (const { link, head } of signalLinks) {
    const s = engine.signalOf(link);
    const lamp = s === 'green' ? 2 : s === 'amber' ? 1 : 0;
    heads[head] = Math.max(heads[head] ?? 0, lamp);
  }
  const key = JSON.stringify(heads);
  if (key === lastSignals) return;
  lastSignals = key;
  lastSignalPost = now;
  post({ type: 'signals', heads });
}

/** Now and then, an incident happens on its own (when switched on). */
function randomIncident(): void {
  if (!engine || !frame || !local || !incidents.on) return;
  const running = eventDefs.filter((d) => d.auto).length + pendingIncidents.length;
  const avoid = [...eventDefs.flatMap((d) => (d.scenario ? [d.at, d.scenario.to] : [d.at])).map((p) => local!.toLocal(p)), ...pendingIncidents];
  const pick = incidents.tick(engine.graph, engine.time, running, incidentBox(local.inner), avoid);
  if (!pick) return;
  pendingIncidents.push(pick.xy);
  post({ type: 'incident', event: pick.type, at: frame.toLngLat(pick.xy), def: pick.def, roadClass: pick.roadClass });
}

/** Where incidents go: the part of the area on screen, if enough of it is (local metres). */
function incidentBox(inner: [number, number, number, number]): [number, number, number, number] {
  if (!viewBox || !local) return inner;
  const a = local.toLocal([viewBox[0], viewBox[1]]), b = local.toLocal([viewBox[2], viewBox[3]]);
  const box: [number, number, number, number] = [Math.max(inner[0], a[0]), Math.max(inner[1], a[1]), Math.min(inner[2], b[0]), Math.min(inner[3], b[1])];
  return box[2] - box[0] > 300 && box[3] - box[1] > 300 ? box : inner;
}

/** Event statuses for the Events panel, about once a second while there are events. */
function postEvents(now: number): void {
  if (!eventDefs.length || now - lastEventPost < EVENTS_MS) return;
  lastEventPost = now;
  post({ type: 'events', status: events.statuses() });
}

/** Congestion levels, about once a second and only when they have changed. */
function postDensity(now: number): void {
  if (!density || now - lastDensityPost < DENSITY_MS) return;
  lastDensityPost = now;
  const levels = density.levels;
  if (lastLevels && lastLevels.length === levels.length && lastLevels.every((v, i) => v === levels[i])) return;
  lastLevels = levels.slice();
  const copy = levels.slice();
  post({ type: 'density', levels: copy }, [copy.buffer]);
}

/** The density overlay's lines: every link, in lon/lat, in its direction of travel. */
function densityLines(graph: RoadGraph, toLngLat: (xy: [number, number]) => [number, number]): GeoJSON.FeatureCollection<GeoJSON.LineString, DensityLineProps> {
  const perEdge = new Map<number, number>();
  for (const l of graph.links) if (!l.ring) perEdge.set(l.edge, (perEdge.get(l.edge) ?? 0) + 1);
  return {
    type: 'FeatureCollection',
    features: graph.links.map((l) => ({
      type: 'Feature',
      id: l.id,
      properties: {
        cls: l.spec.roadClass,
        tw: !l.ring && l.spec.oneway === 0 && (perEdge.get(l.edge) ?? 0) > 1,
        minor: l.spec.roadClass === 'minor' || l.spec.roadClass === 'service',
      },
      geometry: { type: 'LineString', coordinates: l.line.map((p) => toLngLat(p)) },
    })),
  };
}

setInterval(tick, FRAME_MS);
