import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { TrafficEngine } from '../src/sim/engine/engine';
import { EventManager, type Station } from '../src/sim/events/manager';
import type { TrafficEventDef } from '../src/sim/events/types';
import { buildRoadGraph } from '../src/sim/network/build';
import { decodeTile, decodeTileStations, mergeStations } from '../src/sim/network/tiles';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0], dual?: boolean): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, '', dual), curved: false }, structures: [],
});
const doc = (roads: Road[], junctions: Junction[] = []): DesignDocument => ({ roads, junctions, osmEdits: [] });
const junction = (id: string, x: number, y: number): Junction => ({
  id, name: '', position: ll(x, y), control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
  islandRadius: 9, markings: true, osmArms: [], excludedArms: [],
});
const BOUNDS: [number, number, number, number] = [...ll(-1500, -1000), ...ll(1500, 1000)] as [number, number, number, number];
const SW = proj.toLocal([BOUNDS[0], BOUNDS[1]]), NE = proj.toLocal([BOUNDS[2], BOUNDS[3]]);

const station = (kind: Station['kind'], name: string, x: number, y: number): Station => ({ kind, name, at: ll(x, y), xy: [x, y] });

function setup(roads: Road[], defs: TrafficEventDef[], opts: { density?: number; seed?: number; stations?: Station[]; junctions?: Junction[] } = {}) {
  const g = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: doc(roads, opts.junctions) });
  const engine = new TrafficEngine(g, { seed: opts.seed ?? 5, density: opts.density ?? 1 });
  engine.populate();
  const events = new EventManager();
  events.setDefs(defs);
  const net = (e: TrafficEngine) => ({ engine: e, toLocal: proj.toLocal, toLngLat: proj.toLngLat, bounds: [SW[0], SW[1], NE[0], NE[1]] as [number, number, number, number], stations: opts.stations ?? [] });
  events.attach(net(engine));
  return { g, engine, events, net };
}

const call = (x: number, y: number, c: 'medical' | 'fire' | 'police', patch: Partial<TrafficEventDef> = {}): TrafficEventDef => ({
  id: 'x1', number: 1, type: 'emergency', at: ll(x, y), road: '', paused: false, timing: 'realistic', seed: 7, emergency: { call: c, air: false }, ...patch,
});
const collision = (x: number, y: number, patch: Partial<TrafficEventDef> = {}): TrafficEventDef => ({
  id: 'c1', number: 1, type: 'collision', at: ll(x, y), road: '', paused: false, timing: 'short', seed: 4, collision: { severity: 'serious', air: 'yes' }, ...patch,
});

/** Same-lane overlaps right now (blue-light vehicles passing traffic that has moved aside don't count). */
function overlaps(e: TrafficEngine): number {
  const byTrack = new Map<number, typeof e.vehicles>();
  for (const v of e.vehicles) if (!v.siren) byTrack.set(v.track, [...(byTrack.get(v.track) ?? []), v]);
  let n = 0;
  for (const list of byTrack.values()) {
    list.sort((a, b) => a.s - b.s);
    for (let i = 1; i < list.length; i++) if (list[i].s - list[i].p.length < list[i - 1].s - 0.05) n++;
  }
  return n;
}

const blueLights = (e: TrafficEngine) => e.vehicles.filter((v) => v.look && v.siren);

describe('emergency stations from the map tiles', () => {
  it('reads hospitals (not clinics), fire and police stations, one entry each', () => {
    const tiles = [{ x: 8108, y: 5369 }, { x: 8109, y: 5369 }];
    const all = tiles.flatMap((t) => decodeTileStations(fs.readFileSync(new URL(`./fixtures/tiles/14_${t.x}_${t.y}.pbf`, import.meta.url)), t));
    const merged = mergeStations(all);
    const names = merged.map((s) => `${s.kind}:${s.name}`).sort();
    expect(names).toContain('police:Sutton Coldfield Police Station');
    expect(names).toContain('fire:Sutton Coldfield Fire Station');
    expect(names).toContain('hospital:Good Hope Hospital');
    expect(names.some((n) => n.includes('Orthodontics'))).toBe(false); // a clinic
    expect(new Set(names).size).toBe(names.length);
    // Roads and stations come from one read of the tile.
    const t = tiles[1];
    const both = decodeTile(fs.readFileSync(new URL(`./fixtures/tiles/14_${t.x}_${t.y}.pbf`, import.meta.url)), t);
    expect(both.roads.length).toBeGreaterThan(50);
    expect(both.stations.some((s) => s.kind === 'hospital')).toBe(true);
  });

  it('a hospital campus mapped as several points is one hospital', () => {
    const tiles = [{ x: 7959, y: 5537 }, { x: 7960, y: 5537 }];
    const merged = mergeStations(tiles.flatMap((t) => decodeTileStations(fs.readFileSync(new URL(`./fixtures/tiles/14_${t.x}_${t.y}.pbf`, import.meta.url)), t)));
    const hospitals = merged.filter((s) => s.kind === 'hospital');
    expect(hospitals.length).toBeGreaterThan(0);
    for (let i = 0; i < hospitals.length; i++) for (let j = i + 1; j < hospitals.length; j++) {
      const k = Math.cos((hospitals[i].at[1] * Math.PI) / 180) * 111320;
      expect(Math.hypot((hospitals[i].at[0] - hospitals[j].at[0]) * k, (hospitals[i].at[1] - hospitals[j].at[1]) * 111320)).toBeGreaterThan(150);
    }
  });
});

describe('traffic events – emergency calls', () => {
  it('medical: the ambulance sets off from the nearest hospital on blue lights, treats the patient, then takes them to hospital', () => {
    // Eastbound is the north half (keep left); the hospital is just north of the road, the call 1.4 km east.
    // A loop road lets the ambulance turn back for the hospital.
    const hospital = station('hospital', 'St Test Hospital', -1100, 60);
    const roads = [road('a', [[-1400, 0], [1400, 0]], 'a-road'), road('loop', [[-700, 0], [-700, 500], [700, 500], [700, 0]], 'b-road')];
    const { engine, events } = setup(roads, [call(300, 3, 'medical')], { stations: [hospital], junctions: [junction('w', -700, 0), junction('e', 700, 0)] });
    let firstSeen: { x: number; t: number } | null = null, arrivedAt = -1, doneAt = -1, ovl = 0;
    const phases = new Set<string>();
    for (let k = 0; k < 60 * 60 * 10 && doneAt < 0; k++) {
      engine.step(); events.update(0.1);
      if (k % 10) continue;
      const st = events.statuses()[0];
      phases.add(st.phase.replace(/\d+/g, 'n'));
      const amb = blueLights(engine).find((v) => v.look === 'ambulance');
      if (amb && !firstSeen) firstSeen = { x: engine.pose(amb).x, t: k / 10 };
      if (arrivedAt < 0 && /treating/.test(st.phase)) arrivedAt = k / 10;
      if (st.state === 'done') doneAt = k / 10;
      ovl += overlaps(engine);
    }
    // Then it drives back to the hospital (westbound, the other half of the road) and is gone.
    let headedBack = false, goneAt = -1;
    for (let k = 0; k < 6 * 60 * 10 && goneAt < 0; k++) {
      engine.step(); events.update(0.1);
      if (k % 10) continue;
      const amb = engine.vehicles.find((v) => v.look === 'ambulance');
      if (amb && engine.pose(amb).x < 0) headedBack = true;
      if (!amb) goneAt = k / 10;
    }
    expect(headedBack).toBe(true);
    expect(goneAt).toBeGreaterThan(0);
    expect([...phases].some((p) => p.includes('from St Test Hospital'))).toBe(true);
    expect(firstSeen).not.toBeNull();
    expect(Math.abs(firstSeen!.x - -1100)).toBeLessThan(80); // set off at the hospital
    expect(firstSeen!.t).toBeLessThan(150); // 1–2 min to get going
    expect(arrivedAt).toBeGreaterThan(firstSeen!.t + 30); // drove there: 1.4 km
    expect(arrivedAt).toBeLessThan(firstSeen!.t + 240);
    expect(doneAt).toBeGreaterThan(arrivedAt + 14 * 60);
    expect(ovl).toBe(0);
  });

  it('with no station in range it comes in from the edge of the area, timed like a crew from further away', () => {
    const { engine, events } = setup([road('a', [[-1400, 0], [1400, 0]], 'a-road')], [call(300, -3, 'medical')]);
    let firstSeen: { x: number; t: number } | null = null, arrivedAt = -1;
    for (let k = 0; k < 20 * 60 * 10 && arrivedAt < 0; k++) {
      engine.step(); events.update(0.1);
      if (k % 10) continue;
      const amb = blueLights(engine).find((v) => v.look === 'ambulance');
      if (amb && !firstSeen) firstSeen = { x: engine.pose(amb).x, t: k / 10 };
      if (/treating/.test(events.statuses()[0].phase)) arrivedAt = k / 10;
    }
    expect(firstSeen).not.toBeNull();
    expect(Math.abs(Math.abs(firstSeen!.x) - 1400)).toBeLessThan(60); // at the edge
    expect(arrivedAt / 60).toBeGreaterThan(7.5); // 8–12 min from the call
    expect(arrivedAt / 60).toBeLessThan(13.5);
  });

  it('vehicle fire on a motorway: alight on the hard shoulder, the lane beside it closes while the fire crew work, then recovery', () => {
    const { g, engine, events } = setup([road('m', [[-1400, 0], [1400, 0]], 'motorway', true)], [call(200, 8, 'fire', { timing: 'short' })], { density: 0.8 });
    const east = g.links.find((l) => l.line[l.line.length - 1][0] > l.line[0][0])!;
    let burning = 0, burnt = 0, laneClosed = false, fireOnScene = false, policeOnScene = false, recovery = false, doneAt = -1, ovl = 0, inLane0 = 0;
    for (let k = 0; k < 90 * 60 * 10 && doneAt < 0; k++) {
      engine.step(); events.update(0.1);
      if (k % 10) continue;
      const st = events.statuses()[0];
      if (st.state === 'done') { doneAt = k / 10; break; }
      const sc = events.scene();
      const car = sc.find((v) => v.id === 1e8 + 1024);
      if (car?.fire) burning++;
      if (car && !car.fire && car.colour === 1 && /Fire out|Recovery/.test(st.phase)) burnt++;
      if (sc.some((v) => v.kind === 'fire' && v.blue)) fireOnScene = true;
      if (sc.some((v) => v.kind === 'police' && v.blue)) policeOnScene = true;
      if (/Recovery/.test(st.phase)) recovery = true;
      if (/putting it out/.test(st.phase)) {
        laneClosed ||= st.blocked?.[0] === 1;
        // Traffic keeps out of the closed nearside lane right by the scene.
        const x = car ? car.x : 200;
        inLane0 += engine.vehicles.filter((v) => !v.onPath && !v.look && v.link === east.id && v.lane === 0 && Math.abs(engine.pose(v).x - x) < 8).length;
      }
      ovl += overlaps(engine);
    }
    expect(east.lanes).toBe(3);
    expect(burning).toBeGreaterThan(10);
    expect(burnt).toBeGreaterThan(10);
    expect(fireOnScene).toBe(true);
    expect(policeOnScene).toBe(true);
    expect(laneClosed).toBe(true);
    expect(inLane0).toBe(0);
    expect(recovery).toBe(true);
    expect(doneAt).toBeGreaterThan(0);
    expect(ovl).toBe(0);
  });

  it('police stop on a single carriageway: a patrol car pulls a vehicle over onto the verge, then both drive on', () => {
    const { engine, events } = setup([road('a', [[-1400, 0], [1400, 0]], 'a-road')], [call(300, 3, 'police', { timing: 'short' })], { density: 1.2 });
    let pulled = false, policeBehind = false, doneAt = -1, maxBefore = 0;
    const phases = new Set<string>();
    for (let k = 0; k < 30 * 60 * 10 && doneAt < 0; k++) {
      engine.step(); events.update(0.1);
      if (k % 10) continue;
      const st = events.statuses()[0];
      phases.add(st.phase);
      if (st.state === 'done') { doneAt = k / 10; break; }
      const sc = events.scene();
      const car = sc.find((v) => v.id === 1e8 + 1024);
      const pol = sc.find((v) => v.kind === 'police' && v.blue);
      if (car && car.hazard) pulled = true;
      if (car && pol && pol.x < car.x && car.x - pol.x < 12) policeBehind = true;
      maxBefore = Math.max(maxBefore, blueLights(engine).length);
    }
    expect(phases.has('Police pulling a vehicle over')).toBe(true);
    expect(maxBefore).toBe(1); // the patrol car follows on blue lights
    expect(pulled).toBe(true);
    expect(policeBehind).toBe(true);
    expect(doneAt).toBeGreaterThan(0);
  });
});

describe('traffic events – emergency services at a serious collision', () => {
  it('police, ambulance and fire drive through the jam on blue lights, the air ambulance lands beyond the scene, all leave again', () => {
    const { g, engine, events } = setup([road('m', [[-1400, 0], [1400, 0]], 'motorway', true)], [collision(0, 6)], { density: 1.2 });
    const east = g.links.find((l) => l.line[l.line.length - 1][0] > l.line[0][0])!;
    const driving = new Set<string>(), parked = new Set<string>();
    let closedBeforePolice = false, heliAir = 0, heliLanded = 0, corridorOk = 0, corridorBad = 0, ovl = 0, doneAt = -1;
    for (let k = 0; k < 3 * 60 * 60 * 10 && doneAt < 0; k++) {
      engine.step(); events.update(0.1);
      if (k % 10) continue;
      const st = events.statuses()[0];
      if (st.state === 'done') { doneAt = k / 10; break; }
      for (const v of blueLights(engine)) driving.add(v.look!);
      const sc = events.scene();
      for (const v of sc) if (v.blue && (v.kind === 'police' || v.kind === 'ambulance' || v.kind === 'fire')) parked.add(v.kind);
      if (/Road closed/.test(st.phase) && !parked.has('police')) closedBeforePolice = true;
      const heli = sc.find((v) => v.kind === 'helicopter');
      if (heli) { if (heli.colour % 8 >= 2) heliAir++; else heliLanded++; }
      // The corridor: drivers in the offside lane move right, the others left (or, until the
      // blue-light vehicle has got over to the offside, either side of its own lane).
      for (const v of engine.vehicles) {
        if (!v.yieldTo || v.held || v.onPath || v.link !== east.id || v.shiftTo === 0) continue;
        const S = engine.vehicles.find((o) => o.id === v.yieldTo);
        if (!S) continue;
        const n = east.lanes, c = !S.onPath && S.link === east.id && S.lane < n - 1 ? S.lane : n - 2;
        if ((v.lane <= c) === (v.shiftTo > 0)) corridorOk++; else corridorBad++;
      }
      ovl += overlaps(engine);
    }
    expect([...driving].sort()).toEqual(['ambulance', 'fire', 'police']);
    expect([...parked].sort()).toEqual(['ambulance', 'fire', 'police']);
    expect(closedBeforePolice).toBe(false);
    expect(heliAir).toBeGreaterThan(5);
    expect(heliLanded).toBeGreaterThan(60);
    expect(corridorOk).toBeGreaterThan(50);
    expect(corridorBad).toBe(0);
    expect(ovl).toBe(0);
    expect(doneAt).toBeGreaterThan(0);
    // The crews drive off; nothing is left behind.
    for (let k = 0; k < 10 * 60 * 10; k++) { engine.step(); events.update(0.1); }
    expect(engine.vehicles.filter((v) => v.look || v.held)).toHaveLength(0);
    expect(events.scene()).toHaveLength(0);
  });

  it('a rebuild while the ambulance is on its way puts it back where it was, still on blue lights', () => {
    const hospital = station('hospital', 'St Test Hospital', -1200, 60);
    const roads = [road('a', [[-1400, 0], [1400, 0]], 'a-road')];
    const { engine, events, net } = setup(roads, [call(600, 3, 'medical')], { stations: [hospital] });
    let k = 0;
    for (; k < 10 * 60 * 10; k++) {
      engine.step(); events.update(0.1);
      const a = engine.vehicles.find((v) => v.look === 'ambulance');
      if (a && engine.pose(a).x > -600) break;
    }
    const before = engine.vehicles.find((v) => v.look === 'ambulance')!;
    expect(before).toBeDefined();
    const xBefore = engine.pose(before).x;
    const g2 = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: doc(roads) });
    const e2 = new TrafficEngine(g2, { seed: 9, density: 1 });
    e2.populate();
    events.attach(net(e2));
    const after = e2.vehicles.find((v) => v.look === 'ambulance');
    expect(after).toBeDefined();
    expect(after!.siren).toBe(true);
    expect(Math.abs(e2.pose(after!).x - xBefore)).toBeLessThan(60);
    let arrived = false;
    for (let j = 0; j < 5 * 60 * 10 && !arrived; j++) { e2.step(); events.update(0.1); arrived = /treating/.test(events.statuses()[0].phase); }
    expect(arrived).toBe(true);
  });

  it('the air ambulance lands on open ground: clear of buildings and of the road', () => {
    const { engine, events, net } = setup([road('a', [[-1400, 0], [1400, 0]], 'a-road')], [call(300, 3, 'medical', { emergency: { call: 'medical', air: true }, timing: 'short' })]);
    // A block of buildings right beside the road on the near side.
    const block: [number, number][] = [[150, 12], [500, 12], [500, 140], [150, 140]];
    events.attach({ ...net(engine), buildingsNear: () => [block] });
    let pad: { x: number; y: number } | null = null;
    for (let k = 0; k < 30 * 60 * 10 && !pad; k++) {
      engine.step(); events.update(0.1);
      if (k % 10) continue;
      const h = events.scene().find((v) => v.kind === 'helicopter');
      if (h && h.colour % 8 <= 1) pad = { x: h.x, y: h.y };
    }
    expect(pad).not.toBeNull();
    const inBlock = pad!.x > 150 - 12 && pad!.x < 500 + 12 && pad!.y > 12 - 12 && pad!.y < 140 + 12;
    expect(inBlock).toBe(false);
    expect(Math.abs(pad!.y)).toBeGreaterThan(15);
    expect(Math.hypot(pad!.x - 300, pad!.y)).toBeLessThan(200);
  });

  it('removing the event takes its crews off the road at once', () => {
    const { engine, events } = setup([road('a', [[-1400, 0], [1400, 0]], 'a-road')], [call(300, 3, 'fire')]);
    for (let k = 0; k < 20 * 60 * 10 && !engine.vehicles.some((v) => v.look); k++) { engine.step(); events.update(0.1); }
    expect(engine.vehicles.some((v) => v.look)).toBe(true);
    events.setDefs([]);
    expect(engine.vehicles.some((v) => v.look)).toBe(false);
    expect(events.scene()).toHaveLength(0);
  });
});
