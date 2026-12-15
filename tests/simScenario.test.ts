import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { TrafficEngine } from '../src/sim/engine/engine';
import { EventManager } from '../src/sim/events/manager';
import type { ScenarioOptions, TrafficEventDef } from '../src/sim/events/types';
import { buildRoadGraph } from '../src/sim/network/build';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0], patch: Partial<Road['properties']> = {}): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, '', patch.dual), curved: false, ...patch }, structures: [],
});
const junction = (id: string, x: number, y: number): Junction => ({
  id, name: '', position: ll(x, y), control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
  islandRadius: 9, markings: true, osmArms: [], excludedArms: [],
});
const BOUNDS: [number, number, number, number] = [...ll(-1500, -1000), ...ll(1500, 1000)] as [number, number, number, number];
const sw = proj.toLocal([BOUNDS[0], BOUNDS[1]]), ne = proj.toLocal([BOUNDS[2], BOUNDS[3]]);

// A main road east–west with a side road going north at x = 300.
const ROADS = [road('main', [[-1400, 0], [1400, 0]], 'a-primary'), road('side', [[300, 0], [300, 900]], 'country')];
const JUNCTIONS = [junction('j', 300, 0)];

function network(roads: Road[], junctions: Junction[], seed: number, density = 0.6) {
  const g = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: { roads, junctions, osmEdits: [] } as DesignDocument });
  const engine = new TrafficEngine(g, { seed, density });
  engine.populate();
  return { engine, net: { engine, toLocal: proj.toLocal, toLngLat: proj.toLngLat, bounds: [sw[0], sw[1], ne[0], ne[1]] as [number, number, number, number] } };
}

const scenario = (from: [number, number], to: [number, number], opts: Partial<ScenarioOptions> = {}): TrafficEventDef => ({
  id: 's1', number: 1, type: 'scenario', at: ll(...from), road: 'A', paused: false, timing: 'realistic', seed: 9,
  scenario: { to: ll(...to), toRoad: 'B', vehicles: 'mixed', count: 20, rate: 12, ...opts },
});

const run = (engine: TrafficEngine, events: EventManager, seconds: number) => {
  for (let t = 0; t < seconds; t += 0.5) { const before = engine.time; engine.advance(0.5); events.update(engine.time - before); }
};

describe('traffic scenarios', () => {
  it('sends the vehicles from A to B (turning off the main road), times every journey and finishes', () => {
    const { engine, net } = network(ROADS, JUNCTIONS, 3);
    const events = new EventManager();
    events.setDefs([scenario([-1000, -2], [300, 700])]);
    events.attach(net);
    let seenTracked = 0;
    for (let k = 0; k < 600; k++) {
      run(engine, events, 1);
      seenTracked = Math.max(seenTracked, engine.vehicles.filter((v) => v.trip === 1).length);
      if (events.statuses()[0].state === 'done') break;
    }
    const st = events.statuses()[0];
    const t = st.trips!;
    expect(st.state).toBe('done');
    expect(t.sent).toBe(20);
    expect(t.arrived + t.lost).toBe(20);
    expect(t.arrived).toBeGreaterThanOrEqual(18);
    expect(seenTracked).toBeGreaterThan(1);
    // Route: about 1300 m along the main road and 700 m up the side road.
    expect(t.length).toBeGreaterThan(1800);
    expect(t.length).toBeLessThan(2300);
    expect(t.mean!).toBeGreaterThan(t.free * 0.9);
    expect(t.best!).toBeLessThanOrEqual(t.mean!);
    expect(t.worst!).toBeGreaterThanOrEqual(t.mean!);
    // The route drawn on the map runs from A to B.
    const line = st.route!.map(proj.toLocal);
    expect(Math.hypot(line[0][0] + 1000, line[0][1])).toBeLessThan(15);
    expect(Math.hypot(line[line.length - 1][0] - 300, line[line.length - 1][1] - 700)).toBeLessThan(15);
    // Each vehicle left the road at B: none of them are still on it.
    expect(engine.vehicles.some((v) => v.trip === 1)).toBe(false);
  });

  it('keeps sending until removed (continuous), and its vehicles carry on as traffic when it is', () => {
    const { engine, net } = network(ROADS, JUNCTIONS, 4);
    const events = new EventManager();
    events.setDefs([scenario([-1000, -2], [1000, -2], { count: null, rate: 12, vehicles: 'lorries' })]);
    events.attach(net);
    run(engine, events, 200);
    const st = events.statuses()[0];
    expect(st.state).toBe('active');
    expect(st.trips!.sent).toBeGreaterThan(30);
    expect(st.trips!.arrived).toBeGreaterThan(8);
    const mine = engine.vehicles.filter((v) => v.trip === 1);
    expect(mine.length).toBeGreaterThan(3);
    expect(mine.every((v) => v.kind === 'lorry')).toBe(true);
    events.setDefs([]);
    expect(engine.vehicles.some((v) => v.trip === 1)).toBe(false);
    run(engine, events, 5);
    expect(mine.filter((v) => engine.vehicles.includes(v)).length).toBeGreaterThan(0);
  });

  it('follows its vehicles onto a rebuilt network', () => {
    const a = network(ROADS, JUNCTIONS, 5);
    const events = new EventManager();
    events.setDefs([scenario([-1000, -2], [300, 700], { count: 15, rate: 20 })]);
    events.attach(a.net);
    run(a.engine, events, 40);
    const before = events.statuses()[0].trips!;
    expect(before.driving).toBeGreaterThan(3);
    // A new network (as when a road is edited): the vehicles are carried over by position.
    const b = network(ROADS, JUNCTIONS, 6, 0);
    b.engine.vehicles.length = 0;
    b.engine.adopt(a.engine.vehicles.map((v) => { const p = a.engine.pose(v); return { id: v.id, kind: v.kind, x: p.x, y: p.y, heading: p.heading, v: v.v }; }));
    b.engine.time = a.engine.time;
    events.attach(b.net);
    const after = events.statuses()[0].trips!;
    expect(after.driving + after.lost - before.driving).toBe(0);
    expect(after.driving).toBeGreaterThan(0);
    for (let k = 0; k < 400 && events.statuses()[0].state !== 'done'; k++) run(b.engine, events, 1);
    const end = events.statuses()[0].trips!;
    expect(end.sent).toBe(15);
    expect(end.arrived).toBeGreaterThanOrEqual(12);
  });

  it('says why when there is no way there', () => {
    const roads = [road('one', [[-1400, 0], [1400, 0]], 'a-primary', { oneway: true })];
    const { net } = network(roads, [], 7);
    const events = new EventManager();
    // Against the one-way flow.
    events.setDefs([scenario([800, 0], [-800, 0])]);
    events.attach(net);
    const st = events.statuses()[0];
    expect(st.state).toBe('unplaced');
    expect(st.phase).toMatch(/No way by road/);
  });
});
