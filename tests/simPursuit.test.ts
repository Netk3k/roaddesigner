import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { TrafficEngine, type Vehicle } from '../src/sim/engine/engine';
import { LIVERY } from '../src/sim/engine/vehicleTypes';
import { EventManager } from '../src/sim/events/manager';
import type { PursuitOptions, TrafficEventDef } from '../src/sim/events/types';
import { buildRoadGraph } from '../src/sim/network/build';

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
const BOUNDS: [number, number, number, number] = [...ll(-3000, -1500), ...ll(3000, 1500)] as [number, number, number, number];
const SW = proj.toLocal([BOUNDS[0], BOUNDS[1]]), NE = proj.toLocal([BOUNDS[2], BOUNDS[3]]);
const net = (e: TrafficEngine) => ({ engine: e, toLocal: proj.toLocal, toLngLat: proj.toLngLat, bounds: [SW[0], SW[1], NE[0], NE[1]] as [number, number, number, number], stations: [] });

/** An A road with a B-road loop off it (so a chase can go round and round), or a straight motorway. */
const ring = () => [road('a', [[-2800, 0], [2800, 0]], 'a-road'), road('loop', [[-1500, 0], [-1500, 900], [1500, 900], [1500, 0]], 'b-road')];
const ringJ = () => [junction('w', -1500, 0), junction('e', 1500, 0)];
const motorway = () => [road('m', [[-2900, 0], [2900, 0]], 'motorway', true)];

function graph(roads: Road[], junctions: Junction[] = []) {
  return buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: doc(roads, junctions) });
}
function setup(roads: Road[], defs: TrafficEventDef[], opts: { density?: number; junctions?: Junction[]; seed?: number } = {}) {
  const engine = new TrafficEngine(graph(roads, opts.junctions), { seed: opts.seed ?? 5, density: opts.density ?? 1.2 });
  engine.populate();
  const events = new EventManager();
  events.setDefs(defs);
  events.attach(net(engine));
  return { engine, events };
}
const pursuit = (x: number, y: number, o: Partial<PursuitOptions>, patch: Partial<TrafficEventDef> = {}): TrafficEventDef => ({
  id: 'p1', number: 1, type: 'pursuit', at: ll(x, y), road: '', paused: false, timing: 'short', seed: 9,
  pursuit: { risk: 'medium', ending: 'any', air: 'no', ...o }, ...patch,
});

/** Corners of a vehicle's body (the engine's pose is its front). */
function corners(e: TrafficEngine, v: Vehicle): [number, number][] {
  const p = e.pose(v), c = Math.cos(p.heading), s = Math.sin(p.heading);
  const L = v.p.length - 0.2, W = v.p.width - 0.2;
  return [[0, W / 2], [0, -W / 2], [-L, -W / 2], [-L, W / 2]].map(([a, b]) => [p.x + a * c - b * s, p.y + a * s + b * c]);
}
function intersect(A: [number, number][], B: [number, number][]): boolean {
  for (const P of [A, B]) for (let i = 0; i < 4; i++) {
    const [x1, y1] = P[i], [x2, y2] = P[(i + 1) % 4];
    const nx = y2 - y1, ny = x1 - x2;
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const [x, y] of A) { const d = x * nx + y * ny; a0 = Math.min(a0, d); a1 = Math.max(a1, d); }
    for (const [x, y] of B) { const d = x * nx + y * ny; b0 = Math.min(b0, d); b1 = Math.max(b1, d); }
    if (a1 < b0 || b1 < a0) return false;
  }
  return true;
}
/** Vehicles the fleeing car is touching right now. */
function touching(e: TrafficEngine, S: Vehicle): number {
  const A = corners(e, S), pa = e.pose(S);
  let n = 0;
  for (const o of e.vehicles) {
    if (o === S) continue;
    const pb = e.pose(o);
    if (Math.hypot(pa.x - pb.x, pa.y - pb.y) < 25 && intersect(A, corners(e, o))) n++;
  }
  return n;
}

/** Run until the pursuit is over (and everyone has gone), noting the phases and anything touching the suspect. */
function play(engine: TrafficEngine, events: EventManager, minutes: number, each?: (k: number) => void) {
  const phases: string[] = [];
  let touches = 0;
  for (let k = 0; k < minutes * 600; k++) {
    engine.step(); events.update(0.1);
    const S = engine.vehicles.find((v) => v.flee);
    if (S) touches += touching(engine, S);
    each?.(k);
    if (k % 10) continue;
    const st = events.statuses()[0];
    const ph = st.phase.replace(/\d+/g, 'n');
    if (phases[phases.length - 1] !== ph) phases.push(ph);
    if (st.state === 'done' && !engine.vehicles.some((v) => v.look || v.held || v.flee)) break;
  }
  return { phases, touches, status: events.statuses()[0] };
}

describe('fleeing driver (engine)', () => {
  function flee(roads: Road[], density: number, seed: number, secs: number) {
    const g = graph(roads);
    const e = new TrafficEngine(g, { seed, density });
    e.populate();
    e.advance(30);
    const east = new Set(g.links.filter((l) => l.line[0][0] < l.line[l.line.length - 1][0]).map((l) => l.id));
    const S = e.vehicles.filter((v) => east.has(v.link) && v.kind === 'car' && v.s > 50).sort((a, b) => a.s - b.s)[0];
    e.setFlee(S, true);
    let touches = 0, outs = 0, passed = 0, wasOut = false, target: Vehicle | null = null, lanes = 0, lane = S.lane, top = 0;
    for (let k = 0; k < secs * 10 && e.has(S); k++) {
      e.step();
      e.extendRoute(S);
      if (S.out && !wasOut) { outs++; target = e.byId(S.out); }
      if (!S.out && wasOut && target && (!e.has(target) || target.link !== S.link || target.s < S.s)) passed++;
      wasOut = !!S.out;
      if (S.lane !== lane && !S.onPath) { lanes++; lane = S.lane; }
      top = Math.max(top, S.v);
      touches += touching(e, S);
    }
    return { touches, outs, passed, lanes, top, risky: S.risky };
  }

  it('on a single carriageway it overtakes through the oncoming lane when it is clear, and never touches anyone', () => {
    let passed = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const r = flee([road('a', [[-2800, 0], [2800, 0]], 'a-road')], 2.5, seed, 120);
      expect(r.touches).toBe(0);
      expect(r.risky).toBeGreaterThanOrEqual(r.outs); // each overtake is a risky move
      passed += r.passed;
    }
    expect(passed).toBeGreaterThan(5);
  });

  it('on a single carriageway with side roads every 150 m it still overtakes, carrying on straight over the junctions', () => {
    // (A pass at chase speed takes 150–250 m: more than the road between two side roads.)
    const sides: Road[] = [], js: Junction[] = [];
    for (let i = 0; i <= 32; i++) {
      const x = -2400 + 150 * i;
      sides.push(road(`s${i}`, [[x, 0], [x, i % 2 ? 300 : -300]], 'country'));
      js.push(junction(`j${i}`, x, 0));
    }
    let passed = 0, overJunction = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const g = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: doc([road('a', [[-2800, 0], [2800, 0]], 'a-road'), ...sides], js) });
      const e = new TrafficEngine(g, { seed, density: 2.5 });
      e.populate();
      e.advance(30);
      const east = new Set(g.links.filter((l) => l.spec.refId === 'a' && l.line[0][0] < l.line[l.line.length - 1][0]).map((l) => l.id));
      const S = e.vehicles.filter((v) => east.has(v.link) && v.kind === 'car' && v.s > 20).sort((a, b) => e.pose(a).x - e.pose(b).x)[0];
      e.setFlee(S, true);
      let wasOut = false, target: Vehicle | null = null, crossed = false;
      for (let k = 0; k < 1200 && e.has(S); k++) {
        e.step();
        e.extendRoute(S);
        if (S.out && !wasOut) { target = e.byId(S.out); crossed = false; }
        if (S.out && S.onPath) crossed = true;
        if (!S.out && wasOut && target && (!e.has(target) || e.pose(target).x < e.pose(S).x - 3)) { passed++; if (crossed) overJunction++; }
        wasOut = !!S.out;
        expect(touching(e, S)).toBe(0);
      }
    }
    expect(passed).toBeGreaterThan(5);
    expect(overJunction).toBeGreaterThan(1);
  });

  it('on a motorway it weaves between lanes (undertaking too) into real gaps only, well over the limit', () => {
    let lanes = 0, risky = 0;
    for (let seed = 1; seed <= 4; seed++) {
      const r = flee(motorway(), 1.6, seed, 90);
      expect(r.touches).toBe(0);
      expect(r.outs).toBe(0); // no oncoming lane to use on a motorway
      lanes += r.lanes;
      risky += r.risky;
      expect(r.top).toBeGreaterThan(85 * 0.447);
    }
    expect(lanes).toBeGreaterThan(8);
    expect(risky).toBeGreaterThan(4);
  });
});

describe('traffic events – police pursuits', () => {
  it('a chase that ends in a crash closes the motorway; crews come; the lanes reopen one at a time', () => {
    const { engine, events } = setup(motorway(), [pursuit(-2200, 8, { ending: 'crash', risk: 'high' })], { density: 1.4 });
    let chasers = 0, closed = false, wreck = false;
    const blockedSeen: number[] = [];
    const kinds = new Set<string>();
    const r = play(engine, events, 120, (k) => {
      chasers = Math.max(chasers, engine.vehicles.filter((v) => v.chase && v.siren).length);
      if (k % 50) return;
      const st = events.statuses()[0];
      if (st.blocked && blockedSeen[blockedSeen.length - 1] !== st.blocked[0]) blockedSeen.push(st.blocked[0]);
      if (/closed/.test(st.phase) && engine.graph.links.some((l) => engine.router.isClosed(l.id))) closed = true;
      if (engine.vehicles.some((v) => v.held && Math.abs(v.skew) > 0.3)) wreck = true;
      for (const s of events.scene()) kinds.add(s.kind);
    });
    expect(r.touches).toBe(0);
    expect(chasers).toBeGreaterThanOrEqual(1);
    expect(r.phases.some((p) => p.startsWith('Pursuit: suspect fleeing'))).toBe(true);
    expect(r.phases).toContain('Suspect lost control and crashed');
    expect(closed).toBe(true);
    expect(wreck).toBe(true); // slewed across at the barrier
    expect(kinds.has('ambulance') && kinds.has('fire') && kinds.has('police')).toBe(true);
    expect(r.phases.some((p) => /collision investigation/.test(p))).toBe(true);
    expect(r.phases.some((p) => /recovery truck/.test(p))).toBe(true);
    // All 3 lanes closed, then 2, 1, 0 blocked as they reopen one by one.
    expect(blockedSeen[0]).toBe(3);
    expect(blockedSeen.slice(-3)).toEqual([2, 1, 0]);
    expect(r.status.state).toBe('done');
    expect(engine.vehicles.some((v) => v.look || v.held || v.flee)).toBe(false);
  });

  it('a suspect boxed in by stationary traffic still ends in the crash chosen (swerving into the barrier)', () => {
    // A serious collision ahead has stopped every lane.
    const blocked: TrafficEventDef = {
      id: 'c1', number: 2, type: 'collision', at: ll(-600, 8), road: '', paused: false, timing: 'long', seed: 3,
      collision: { severity: 'serious', air: 'no' },
    };
    const { engine, events } = setup(motorway(), [pursuit(-2000, 8, { ending: 'crash', risk: 'never' }, { timing: 'realistic' }), blocked], { density: 1.4 });
    let crashed = false, slowest = Infinity;
    for (let k = 0; k < 25 * 600 && !crashed; k++) {
      engine.step(); events.update(0.1);
      const S = engine.vehicles.find((v) => v.flee);
      if (S && k > 600) slowest = Math.min(slowest, S.v);
      crashed = /lost control/.test(events.statuses()[0].phase);
    }
    expect(slowest).toBeLessThan(1); // it was stuck in the queue
    expect(crashed).toBe(true);
  });

  it('caught: a stinger stops the car on a single carriageway, the driver is arrested, the car is recovered', () => {
    const { engine, events } = setup(ring(), [pursuit(-900, 3, { ending: 'caught' })], { junctions: ringJ() });
    let prop = false, police = 0, arrestedAlone = 0;
    const r = play(engine, events, 60, (k) => {
      if (k % 50) return;
      const sc = events.scene();
      const car = sc.find((s) => s.kind === 'car' && s.hazard);
      if (car) prop = true;
      police = Math.max(police, sc.filter((s) => s.kind === 'police' && s.blue).length);
      // Arrested: only with a patrol car pulled up at the car.
      if (car && /arrested/.test(events.statuses()[0].phase)) {
        const near = engine.vehicles.some((v) => v.look === 'police' && Math.hypot(engine.pose(v).x - car.x, engine.pose(v).y - car.y) < 60)
          || sc.some((s) => s.kind === 'police' && Math.hypot(s.x - car.x, s.y - car.y) < 60);
        if (!near) arrestedAlone++;
      }
    });
    expect(arrestedAlone).toBe(0);
    expect(r.touches).toBe(0);
    expect(r.phases.some((p) => /stinger deployed/.test(p))).toBe(true);
    expect(r.phases.some((p) => /Suspect stopped and arrested/.test(p))).toBe(true);
    expect(r.phases.some((p) => /Recovery truck/.test(p))).toBe(true);
    expect(prop).toBe(true);
    expect(police).toBeGreaterThanOrEqual(1);
    expect(r.status.state).toBe('done');
    expect(engine.vehicles.some((v) => v.look || v.held || v.flee)).toBe(false);
  });

  it('escape: the driver gets away and the patrol cars give up', () => {
    const { engine, events } = setup(ring(), [pursuit(-900, 3, { ending: 'escape' })], { junctions: ringJ() });
    const r = play(engine, events, 30);
    expect(r.touches).toBe(0);
    expect(r.phases.some((p) => /got away/.test(p))).toBe(true);
    expect(r.status.state).toBe('done');
    expect(engine.vehicles.some((v) => v.look || v.flee || v.chase)).toBe(false);
  });

  it('the police helicopter flies in and circles over the car it tracks; the marker follows the chase', () => {
    const { engine, events } = setup(ring(), [pursuit(-900, 3, { ending: 'escape', air: 'yes' }, { timing: 'realistic' })], { junctions: ringJ() });
    let over = 0, near = 0;
    const marks: LngLat[] = [];
    for (let k = 0; k < 4 * 600; k++) {
      engine.step(); events.update(0.1);
      if (k % 20) continue;
      const st = events.statuses()[0];
      if (st.at) marks.push(st.at);
      const h = events.scene().find((s) => s.kind === 'helicopter');
      const S = engine.vehicles.find((v) => v.flee);
      if (!h || !S) continue;
      expect(Math.floor(h.colour / 8)).toBe(LIVERY.police);
      expect(h.colour % 8).toBeGreaterThanOrEqual(2); // in the air
      if (/helicopter overhead/.test(st.phase)) {
        over++;
        const p = engine.pose(S);
        if (Math.hypot(h.x - p.x, h.y - p.y) < 450) near++;
      }
    }
    expect(over).toBeGreaterThan(10);
    expect(near / over).toBeGreaterThan(0.8);
    const k = Math.cos((O[1] * Math.PI) / 180) * 111320;
    // (Round the loop it may end up back where it started: the furthest it got.)
    const moved = Math.max(...marks.map((m) => Math.hypot((m[0] - marks[0][0]) * k, (m[1] - marks[0][1]) * 111320)));
    expect(moved).toBeGreaterThan(1000);
  });

  it('a rebuild mid-chase keeps the same driver fleeing, with patrol cars back on its tail', () => {
    const roads = ring(), junctions = ringJ();
    const { engine, events } = setup(roads, [pursuit(-900, 3, { ending: 'caught' }, { timing: 'realistic' })], { junctions });
    for (let k = 0; k < 40 * 10; k++) { engine.step(); events.update(0.1); }
    const S = engine.vehicles.find((v) => v.flee)!;
    expect(S).toBeDefined();
    const at = engine.pose(S);
    // As the worker does: traffic (not event vehicles) carried over to a new network.
    const e2 = new TrafficEngine(graph(roads, junctions), { seed: 11, density: 1.2 });
    e2.adopt(engine.vehicles.filter((v) => !EventManager.isEventVehicle(v)).map((v) => { const p = engine.pose(v); return { id: v.id, kind: v.kind, x: p.x, y: p.y, heading: p.heading, v: v.v }; }));
    events.attach(net(e2));
    const S2 = e2.vehicles.find((v) => v.flee);
    expect(S2?.id).toBe(S.id);
    expect(Math.hypot(e2.pose(S2!).x - at.x, e2.pose(S2!).y - at.y)).toBeLessThan(30);
    expect(e2.vehicles.filter((v) => v.chase && v.siren).length).toBeGreaterThanOrEqual(1);
    let still = 0;
    for (let k = 0; k < 20 * 10; k++) { e2.step(); events.update(0.1); if (e2.vehicles.some((v) => v.flee)) still++; }
    expect(still).toBe(200);
  });

  it('removing a pursuit ends it at once: the patrol cars leave the road, the driver is just traffic again', () => {
    const { engine, events } = setup(ring(), [pursuit(-900, 3, { ending: 'any', air: 'yes' }, { timing: 'realistic' })], { junctions: ringJ() });
    for (let k = 0; k < 60 * 10; k++) { engine.step(); events.update(0.1); }
    expect(engine.vehicles.some((v) => v.flee)).toBe(true);
    events.setDefs([]);
    expect(engine.vehicles.some((v) => v.flee || v.chase || v.look || v.held)).toBe(false);
    expect(events.scene().length).toBe(0);
    for (let k = 0; k < 100; k++) engine.step();
  });
});
