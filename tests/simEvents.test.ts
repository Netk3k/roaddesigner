import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { TrafficEngine } from '../src/sim/engine/engine';
import { EventManager } from '../src/sim/events/manager';
import type { TrafficEventDef } from '../src/sim/events/types';
import { buildRoadGraph } from '../src/sim/network/build';
import { CLOSED_LEVEL, DensityTracker } from '../src/sim/engine/density';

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

function setup(roads: Road[], defs: TrafficEventDef[], density = 1, seed = 5, junctions: Junction[] = []) {
  const g = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: doc(roads, junctions) });
  // A set flow, whatever the queues: these check how traffic copes with events.
  const engine = new TrafficEngine(g, { seed, density, respondToDelay: false });
  engine.populate();
  const events = new EventManager();
  events.setDefs(defs);
  const sw = proj.toLocal([BOUNDS[0], BOUNDS[1]]), ne = proj.toLocal([BOUNDS[2], BOUNDS[3]]);
  events.attach({ engine, toLocal: proj.toLocal, bounds: [sw[0], sw[1], ne[0], ne[1]] });
  return { g, engine, events };
}

const breakdown = (x: number, y: number, patch: Partial<TrafficEventDef> = {}): TrafficEventDef => ({
  id: 'e1', number: 1, type: 'breakdown', at: ll(x, y), road: '', paused: false, timing: 'short', seed: 3, breakdown: { where: 'auto' }, ...patch,
});

/**
 * Same-lane overlaps right now. A vehicle on blue lights passing traffic that
 * has moved aside for it (down the corridor, or past drivers pulled over to
 * the left) shares its lane with them side by side: not an overlap.
 */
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

describe('traffic events – breakdowns', () => {
  it('in the nearside lane of a dual carriageway: traffic merges past, then recovery clears it', () => {
    // Eastbound carriageway of a dual A road is north of the centreline (keep left).
    const { g, engine, events } = setup([road('a', [[-1400, 0], [1400, 0]], 'a-primary', true)], [breakdown(0, 5)]);
    const east = g.links.find((l) => l.line[l.line.length - 1][0] > l.line[0][0])!;
    expect(east.lanes).toBe(2);
    let held = 0, passedInLane1 = 0, ovl = 0, maxBlocked = 0;
    const arrivedBefore = engine.counters.arrived;
    let doneAt = -1;
    for (let k = 0; k < 20 * 60 * 10 && doneAt < 0; k++) {
      engine.step();
      events.update(0.1);
      if (k % 10 === 0) {
        ovl += overlaps(engine);
        const st = events.statuses()[0];
        if (st.state === 'done') doneAt = k;
        maxBlocked = Math.max(maxBlocked, st.blocked?.[0] ?? 0);
        held = engine.vehicles.filter((v) => v.held).length;
        passedInLane1 += engine.vehicles.filter((v) => !v.onPath && v.link === east.id && v.lane === 1 && Math.abs(v.s - 1400) < 30).length;
      }
    }
    expect(doneAt).toBeGreaterThan(0); // cleared within 20 simulated minutes at 'short' timings
    expect(maxBlocked).toBe(1);
    expect(held).toBe(0); // released at the end
    expect(passedInLane1).toBeGreaterThan(20); // traffic keeps going past in the offside lane
    expect(engine.counters.arrived - arrivedBefore).toBeGreaterThan(100);
    expect(ovl).toBe(0);
    expect(engine.counters.removedStuck).toBeLessThan(5);
  });

  it('while it blocks the lane, the car stays put and nobody stays queued in that lane', () => {
    const { g, engine, events } = setup([road('a', [[-1400, 0], [1400, 0]], 'a-primary', true)], [breakdown(0, 5, { timing: 'long' })], 1.3);
    const east = g.links.find((l) => l.line[l.line.length - 1][0] > l.line[0][0])!;
    for (let k = 0; k < 3000; k++) { engine.step(); events.update(0.1); }
    const car = engine.vehicles.find((v) => v.held)!;
    expect(car).toBeTruthy();
    expect(car.v).toBe(0);
    expect(car.link).toBe(east.id);
    expect(car.lane).toBe(0);
    const s0 = car.s;
    let queuedBehind = 0;
    for (let k = 0; k < 1200; k++) {
      engine.step(); events.update(0.1);
      if (k % 50 === 0) queuedBehind += engine.vehicles.filter((v) => v.track === car.track && v !== car && v.s < car.s && car.s - v.s < 60 && v.v < 0.5).length;
    }
    expect(car.s).toBeCloseTo(s0, 3);
    expect(queuedBehind).toBeLessThan(12); // drivers move out rather than sit behind it
    expect(events.statuses()[0].phase).toMatch(/nearside lane/);
  });

  it('on a motorway: onto the hard shoulder, traffic slows past, recovery truck arrives', () => {
    const { g, engine, events } = setup([road('m', [[-1400, 0], [1400, 0]], 'motorway', true)], [breakdown(200, 8)]);
    let sawScene = 0, sawTruck = 0, maxSpeedPast = 0, fastBefore = 0, lane0Held = 0;
    for (let k = 0; k < 20 * 60 * 10; k++) {
      engine.step(); events.update(0.1);
      if (k % 20) continue;
      const sc = events.scene();
      if (sc.length) sawScene++;
      if (sc.length === 2) sawTruck++;
      lane0Held += engine.vehicles.filter((v) => v.held).length;
      for (const v of engine.vehicles) {
        if (v.onPath || v.held || v.p.maxSpeed < 30) continue;
        if (events.statuses()[0].state === 'active' && Math.abs(v.s - 1598) < 6 && g.links[v.link].line[0][0] < 0) maxSpeedPast = Math.max(maxSpeedPast, v.v);
        if (Math.abs(v.s - 1000) < 6) fastBefore = Math.max(fastBefore, v.v);
      }
      if (events.statuses()[0].state === 'done') break;
    }
    expect(lane0Held).toBe(0); // nothing held in the running lanes
    expect(fastBefore).toBeGreaterThan(28); // ~65 mph+ well before it
    expect(maxSpeedPast).toBeLessThan(50 * 0.44704 * 1.08); // about 50 mph going past
    expect(sawScene).toBeGreaterThan(10);
    expect(sawTruck).toBeGreaterThan(0);
    expect(events.statuses()[0].state).toBe('done');
    expect(events.scene()).toHaveLength(0);
  });

  it('on a single carriageway: pulls onto the verge (no lane blocked)', () => {
    const { events } = setup([road('c', [[-1400, 0], [1400, 0]], 'country')], [breakdown(0, 2)]);
    const st = events.statuses()[0];
    expect(st.state).toBe('active');
    expect(st.blocked).toEqual([0, 1]);
    expect(events.statuses()[0].phase).toMatch(/verge/);
  });

  it('stopped in the lane of a single carriageway: traffic edges past slowly, steering round it', () => {
    const { g, engine, events } = setup([road('c', [[-1400, 0], [1400, 0]], 'a-road')], [breakdown(0, 2, { timing: 'long', breakdown: { where: 'lane' } })]);
    const east = g.links.find((l) => l.line[l.line.length - 1][0] > l.line[0][0])!;
    const arrived0 = engine.counters.arrived;
    let past = 0, maxV = 0, shifted = 0;
    for (let k = 0; k < 6000; k++) {
      engine.step(); events.update(0.1);
      if (k < 600 || k % 10) continue;
      for (const v of engine.vehicles) {
        if (v.onPath || v.link !== east.id || Math.abs(v.s - v.p.length / 2 - 1400) > 3) continue;
        past++;
        maxV = Math.max(maxV, v.v);
        if (engine.pose(v).y < east.line[0][1] - 1.5) shifted++;
      }
    }
    expect(events.statuses()[0].phase).toMatch(/edging past/);
    expect(events.statuses()[0].blocked).toEqual([1, 1]);
    expect(past).toBeGreaterThan(20);
    expect(shifted).toBe(past); // every one steers round it
    expect(maxV).toBeLessThan(10 * 0.44704 * 1.15);
    expect(engine.counters.arrived - arrived0).toBeGreaterThan(50);
    expect(engine.counters.removedStuck).toBe(0);
  });

  it('pausing an event stops its clock; far from any road it is unplaced; outside the area it waits', () => {
    const { engine, events } = setup([road('c', [[-1400, 0], [1400, 0]], 'a-primary', true)], [
      breakdown(0, 5, { id: 'p', number: 1, paused: true }),
      breakdown(0, 400, { id: 'u', number: 2 }),
      breakdown(5000, 0, { id: 'o', number: 3 }),
    ]);
    for (let k = 0; k < 300; k++) { engine.step(); events.update(0.1); }
    const by = Object.fromEntries(events.statuses().map((s) => [s.id, s]));
    expect(by.p.state).toBe('paused');
    expect(by.p.elapsed).toBe(0);
    expect(by.u.state).toBe('unplaced');
    expect(by.o.state).toBe('outside');
  });

  it('survives a rebuild: the broken-down car is put back where it stopped', () => {
    const roads = [road('a', [[-1400, 0], [1400, 0]], 'a-primary', true)];
    const { engine, events } = setup(roads, [breakdown(0, 5, { timing: 'long' })]);
    for (let k = 0; k < 1500; k++) { engine.step(); events.update(0.1); }
    const before = engine.vehicles.find((v) => v.held)!;
    const p0 = engine.pose(before);
    const elapsed = events.statuses()[0].elapsed;
    // A new network (as after an edit): traffic carried over except event vehicles.
    const g2 = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: doc(roads) });
    const e2 = new TrafficEngine(g2, { seed: 9 });
    e2.adopt(engine.vehicles.filter((v) => !v.held).map((v) => { const p = engine.pose(v); return { id: v.id, kind: v.kind, x: p.x, y: p.y, heading: p.heading, v: v.v }; }));
    const sw = proj.toLocal([BOUNDS[0], BOUNDS[1]]), ne = proj.toLocal([BOUNDS[2], BOUNDS[3]]);
    events.attach({ engine: e2, toLocal: proj.toLocal, bounds: [sw[0], sw[1], ne[0], ne[1]] });
    for (let k = 0; k < 20; k++) { e2.step(); events.update(0.1); }
    const after = e2.vehicles.find((v) => v.held)!;
    expect(after).toBeTruthy();
    const p1 = e2.pose(after);
    expect(Math.hypot(p1.x - p0.x, p1.y - p0.y)).toBeLessThan(16);
    expect(events.statuses()[0].elapsed).toBeGreaterThan(elapsed);
  });
});

const collision = (x: number, y: number, severity: 'minor' | 'serious', patch: Partial<TrafficEventDef> = {}): TrafficEventDef => ({
  id: 'c1', number: 1, type: 'collision', at: ll(x, y), road: '', paused: false, timing: 'short', seed: 4, collision: { severity }, ...patch,
});

describe('traffic events – collisions', () => {
  it('minor, on a dual carriageway: blocks the lane under the click, then the vehicles are moved aside and it clears', () => {
    // Eastbound carriageway north of the centreline; its offside lane (1) is nearer the centre.
    const { g, engine, events } = setup([road('a', [[-1400, 0], [1400, 0]], 'a-primary', true)], [collision(0, 2.5, 'minor')]);
    const east = g.links.find((l) => l.line[l.line.length - 1][0] > l.line[0][0])!;
    let crashLane = -1, skewed = false, passedLane0 = 0, ovl = 0, sawAside = false, blockedMax = 0, doneAt = -1;
    for (let k = 0; k < 30 * 60 * 10 && doneAt < 0; k++) {
      engine.step(); events.update(0.1);
      if (k % 10) continue;
      ovl += overlaps(engine);
      const st = events.statuses()[0];
      if (st.state === 'done') { doneAt = k; break; }
      blockedMax = Math.max(blockedMax, st.blocked?.[0] ?? 0);
      const held = engine.vehicles.filter((v) => v.held);
      if (held.length) {
        expect(held.length).toBe(2);
        crashLane = held[0].lane;
        expect(held.every((v) => v.link === east.id && v.lane === crashLane && v.v === 0)).toBe(true);
        skewed ||= held.some((v) => Math.abs(v.skew) > 0.05);
      }
      if (/moved to the/.test(st.phase)) {
        sawAside = true;
        expect(held).toHaveLength(0);
        expect(st.blocked?.[0]).toBe(0);
        expect(events.scene().length).toBeGreaterThanOrEqual(2);
        expect(events.scene().every((sv) => sv.hazard || (sv.kind === 'police' && sv.blue))).toBe(true);
      }
      passedLane0 += engine.vehicles.filter((v) => !v.onPath && v.link === east.id && v.lane === 0 && Math.abs(v.s - 1400) < 30).length;
    }
    expect(crashLane).toBe(1);
    expect(skewed).toBe(true);
    expect(blockedMax).toBe(1);
    expect(sawAside).toBe(true);
    expect(doneAt).toBeGreaterThan(0);
    expect(passedLane0).toBeGreaterThan(20);
    expect(ovl).toBe(0);
    expect(engine.vehicles.some((v) => v.held)).toBe(false);
    expect(engine.counters.removedStuck).toBeLessThan(5);
  });

  it('minor, on a motorway: traffic officers attend with blue lights', () => {
    const { events, engine } = setup([road('m', [[-1400, 0], [1400, 0]], 'motorway', true)], [collision(0, 6, 'minor')]);
    let police = 0, phaseOfficers = false;
    for (let k = 0; k < 30 * 60 * 10; k++) {
      engine.step(); events.update(0.1);
      if (k % 50) continue;
      const st = events.statuses()[0];
      if (st.state === 'done') break;
      phaseOfficers ||= /traffic officers/.test(st.phase);
      police += events.scene().filter((sv) => sv.kind === 'police' && sv.blue).length;
    }
    expect(phaseOfficers).toBe(true);
    expect(police).toBeGreaterThan(5);
    expect(events.statuses()[0].state).toBe('done');
  });

  it('minor, on a single carriageway: blocks the road briefly, then traffic edges past', () => {
    const { engine, events } = setup([road('c', [[-1400, 0], [1400, 0]], 'a-road')], [collision(0, 2, 'minor')]);
    let blockedAtFirst = false, edging = false, stuckWhileEdging = 0;
    for (let k = 0; k < 30 * 60 * 10; k++) {
      engine.step(); events.update(0.1);
      if (k % 20) continue;
      const st = events.statuses()[0];
      if (st.state === 'done') break;
      if (/blocking the road/.test(st.phase)) blockedAtFirst = true;
      if (/edging past/.test(st.phase)) {
        edging = true;
        expect(engine.vehicles.some((v) => v.held)).toBe(false);
      }
      stuckWhileEdging = engine.counters.removedStuck;
    }
    expect(blockedAtFirst).toBe(true);
    expect(edging).toBe(true);
    expect(events.statuses()[0].state).toBe('done');
    expect(stuckWhileEdging).toBeLessThan(5);
  });

  it('serious: the road is closed both ways, traffic is sent round the other way, emergency services attend, then it reopens', () => {
    // A single carriageway with a loop road round the north: closing the middle sends traffic round the loop.
    const roads = [
      road('main', [[-1400, 0], [1400, 0]], 'a-road'),
      road('loop', [[-700, 0], [-700, 500], [700, 500], [700, 0]], 'b-road'),
    ];
    const { g, engine, events } = setup(roads, [collision(0, 2, 'serious')], 1, 5, [junction('w', -700, 0), junction('e', 700, 0)]);
    const middle = g.links.filter((l) => !l.ring && l.spec.roadClass !== 'secondary' && Math.min(...l.line.map((p) => p[0])) < 0 && Math.max(...l.line.map((p) => p[0])) > 0 && l.line.every((p) => Math.abs(p[1]) < 20));
    expect(middle).toHaveLength(2); // both directions of the middle section
    const loop = g.links.filter((l) => l.line.some((p) => p[1] > 400));
    let allBlocked = false, closed = false, kinds = new Set<string>(), routedThroughClosed = 0, loopTraffic = 0, through = false;
    let loopBefore = 0, samples = 0;
    for (let k = 0; k < 60 * 60 * 10; k++) {
      engine.step(); events.update(0.1);
      if (k % 20) continue;
      const st = events.statuses()[0];
      if (st.state === 'done') break;
      samples++;
      const onLoop = engine.vehicles.filter((v) => !v.onPath && loop.some((l) => l.id === v.link)).length;
      if (st.blocked && st.blocked[0] === st.blocked[1]) allBlocked = true;
      if (/Road closed/.test(st.phase)) {
        closed = true;
        expect(middle.every((l) => engine.isClosed(l.id))).toBe(true);
        loopTraffic += onLoop;
        // Nobody still on its way into the closed road, unless already committed to it.
        routedThroughClosed += engine.vehicles.filter((v) => !v.onPath && !middle.some((l) => l.id === v.link) && v.route.slice(v.ri + 2).some((r) => middle.some((l) => l.id === r))).length;
      } else loopBefore += onLoop;
      if (/let past/.test(st.phase)) through = true;
      for (const sv of events.scene()) if (sv.blue) kinds.add(sv.kind);
    }
    expect(allBlocked).toBe(true);
    expect(closed).toBe(true);
    expect(through).toBe(true);
    expect([...kinds].sort()).toEqual(['ambulance', 'fire', 'police']);
    expect(routedThroughClosed).toBe(0);
    expect(loopTraffic).toBeGreaterThan(loopBefore);
    expect(events.statuses()[0].state).toBe('done');
    expect(middle.some((l) => engine.isClosed(l.id))).toBe(false);
    expect(engine.vehicles.some((v) => v.held)).toBe(false);
    expect(samples).toBeGreaterThan(0);
  });

  it('serious, on a three-lane motorway: every lane stops, then trapped traffic is let past in the free lane', () => {
    const { g, engine, events } = setup([road('m', [[-1400, 0], [1400, 0]], 'motorway', true)], [collision(0, 6, 'serious')], 1.2);
    const east = g.links.find((l) => l.line[l.line.length - 1][0] > l.line[0][0])!;
    let maxBlocked = 0, throughBlocked = -1, movedPast = 0, ovl = 0;
    for (let k = 0; k < 60 * 60 * 10; k++) {
      engine.step(); events.update(0.1);
      if (k % 20) continue;
      ovl += overlaps(engine);
      const st = events.statuses()[0];
      if (st.state === 'done') break;
      maxBlocked = Math.max(maxBlocked, st.blocked?.[0] ?? 0);
      if (/let past/.test(st.phase)) {
        throughBlocked = st.blocked![0];
        movedPast += engine.vehicles.filter((v) => !v.onPath && !v.held && v.link === east.id && v.s > 1500 && v.s < 1560 && v.v > 1).length;
      }
    }
    expect(east.lanes).toBe(3);
    expect(maxBlocked).toBe(3);
    expect(throughBlocked).toBe(2);
    expect(movedPast).toBeGreaterThan(5);
    expect(ovl).toBe(0);
    expect(events.statuses()[0].state).toBe('done');
  });

  it('survives a rebuild: crashed vehicles go back, and the closure is put back on the new network', () => {
    const roads = [road('a', [[-1400, 0], [1400, 0]], 'a-primary', true)];
    const { engine, events } = setup(roads, [collision(0, 5, 'serious', { timing: 'long' })]);
    for (let k = 0; k < 12000; k++) { engine.step(); events.update(0.1); }
    expect(events.statuses()[0].phase).toMatch(/Road closed/);
    const crashed = engine.vehicles.filter((v) => v.held && v.skew !== 0).map((v) => engine.pose(v));
    expect(crashed.length).toBeGreaterThanOrEqual(2);
    const g2 = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: doc(roads) });
    const e2 = new TrafficEngine(g2, { seed: 9 });
    e2.adopt(engine.vehicles.filter((v) => !v.held).map((v) => { const p = engine.pose(v); return { id: v.id, kind: v.kind, x: p.x, y: p.y, heading: p.heading, v: v.v }; }));
    const sw = proj.toLocal([BOUNDS[0], BOUNDS[1]]), ne = proj.toLocal([BOUNDS[2], BOUNDS[3]]);
    events.attach({ engine: e2, toLocal: proj.toLocal, bounds: [sw[0], sw[1], ne[0], ne[1]] });
    for (let k = 0; k < 20; k++) { e2.step(); events.update(0.1); }
    const again = e2.vehicles.filter((v) => v.held && v.skew !== 0).map((v) => e2.pose(v));
    expect(again).toHaveLength(crashed.length);
    for (const p of crashed) expect(Math.min(...again.map((q) => Math.hypot(q.x - p.x, q.y - p.y)))).toBeLessThan(3);
    const east = g2.links.find((l) => l.line[l.line.length - 1][0] > l.line[0][0])!;
    expect(e2.isClosed(east.id)).toBe(true);
  });
});

const works = (x: number, y: number, o: Partial<NonNullable<TrafficEventDef['roadworks']>> = {}, patch: Partial<TrafficEventDef> = {}): TrafficEventDef => ({
  id: 'w1', number: 1, type: 'roadworks', at: ll(x, y), road: '', paused: false, timing: 'realistic', seed: 2,
  roadworks: { lanes: 1, length: 500, control: 'lights', hours: null, ...o }, ...patch,
});

const eastOf = (g: ReturnType<typeof buildRoadGraph>) => g.links.find((l) => l.line[l.line.length - 1][0] > l.line[0][0] && l.line.every((p) => Math.abs(p[1]) < 30))!;
const westOf = (g: ReturnType<typeof buildRoadGraph>) => g.links.find((l) => l.line[l.line.length - 1][0] < l.line[0][0] && l.line.every((p) => Math.abs(p[1]) < 30))!;

describe('traffic events – roadworks', () => {
  it('a lane coned off on a dual carriageway: drivers merge out before the taper, stay out, and slow to 50 mph', () => {
    // The eastbound carriageway is centred 5.4 m north: y 7 is its nearside lane.
    const { g, engine, events } = setup([road('a', [[-1400, 0], [1400, 0]], 'a-primary', true)], [works(0, 7)]);
    const east = eastOf(g);
    expect(east.lanes).toBe(2);
    // Eastbound s = x + 1400 (the works from about x −250 to +250).
    let inClosed = 0, maxSpeed = 0, passed = 0, ovl = 0;
    const arrived0 = engine.counters.arrived;
    for (let k = 0; k < 15 * 60 * 10; k++) {
      engine.step(); events.update(0.1);
      if (k % 10 || k < 1200) continue;
      ovl += overlaps(engine);
      for (const v of engine.vehicles) {
        if (v.onPath || v.link !== east.id || v.s < 1160 || v.s > 1640) continue;
        if (v.lane === 0) inClosed++;
        maxSpeed = Math.max(maxSpeed, v.v);
        if (v.s > 1600) passed++;
      }
    }
    const st = events.statuses()[0];
    expect(st.phase).toMatch(/Nearside lane closed · 50 mph/); // a 70 mph road
    expect(st.blocked).toEqual([1, 2]);
    expect(st.remaining).toBeNull(); // until removed
    expect(inClosed).toBe(0);
    expect(passed).toBeGreaterThan(50);
    expect(maxSpeed).toBeLessThan(50 * 0.44704 * 1.1);
    expect(ovl).toBe(0);
    expect(engine.counters.arrived - arrived0).toBeGreaterThan(150);
    expect(engine.counters.removedStuck).toBeLessThan(5);
    // Cones taper in and line the lane; a works vehicle inside.
    const scene = events.scene();
    expect(scene.filter((v) => v.kind === 'cone').length).toBeGreaterThan(30);
    expect(scene.some((v) => v.kind === 'works' && v.hazard)).toBe(true);
    // Removing the works opens the lane again.
    events.setDefs([]);
    let back = 0;
    for (let k = 0; k < 3000; k++) {
      engine.step(); events.update(0.1);
      if (k % 10 === 0) back += engine.vehicles.filter((v) => !v.onPath && v.link === east.id && v.lane === 0 && v.s > 1200 && v.s < 1600).length;
    }
    expect(back).toBeGreaterThan(10);
  });

  it('two offside lanes of a three-lane motorway (side under the click), 50 mph, finished after the hours set', () => {
    const { g, engine, events } = setup([road('m', [[-1400, 0], [1400, 0]], 'motorway', true)], [works(0, 3, { lanes: 2, hours: 0.25 })], 1.1);
    const east = eastOf(g);
    expect(east.lanes).toBe(3);
    let inClosed = 0, inOpen = 0, maxSpeed = 0, doneAt = -1;
    for (let k = 0; k < 20 * 60 * 10; k++) {
      engine.step(); events.update(0.1);
      if (k % 10 || k < 1200) continue;
      const st = events.statuses()[0];
      if (st.state === 'done') { doneAt = k; break; }
      expect(st.phase).toMatch(/2 offside lanes closed · 50 mph/);
      for (const v of engine.vehicles) {
        if (v.onPath || v.link !== east.id || v.s < 1160 || v.s > 1640) continue;
        if (v.lane > 0) inClosed++; else inOpen++;
        maxSpeed = Math.max(maxSpeed, v.v);
      }
    }
    expect(doneAt).toBeGreaterThan(0);
    expect(doneAt / 10).toBeCloseTo(900, -1); // 15 simulated minutes
    expect(inClosed).toBe(0);
    expect(inOpen).toBeGreaterThan(50);
    expect(maxSpeed).toBeLessThan(50 * 0.44704 * 1.1);
    expect(engine.counters.removedStuck).toBeLessThan(5);
    expect(events.scene()).toHaveLength(0);
  });

  for (const control of ['lights', 'giveway'] as const) {
    it(`one lane for both directions on a single carriageway (${control === 'lights' ? 'temporary lights' : 'give way to oncoming'})`, () => {
      const { g, engine, events } = setup([road('a', [[-1400, 0], [1400, 0]], 'a-road')], [works(0, 2, { length: 150, control })]);
      const east = eastOf(g), west = westOf(g);
      expect(east.lanes).toBe(1);
      // The works: eastbound s 1325–1475; westbound the same stretch.
      const wasBefore = new Map<number, boolean>();
      const through = { east: 0, west: 0 };
      let clash = 0, sawGreen = new Set<string>(), maxWait = 0;
      for (let k = 0; k < 20 * 60 * 10; k++) {
        engine.step(); events.update(0.1);
        if (k % 5) continue;
        let inE = 0, inW = 0;
        for (const v of engine.vehicles) {
          if (v.onPath) continue;
          const x = v.link === east.id ? v.s - 1400 : v.link === west.id ? 1400 - v.s : NaN;
          if (Number.isNaN(x)) continue;
          const eastbound = v.link === east.id;
          if (Math.abs(x) < 70) { if (eastbound) inE++; else inW++; }
          const before = eastbound ? x < -100 : x > 100;
          const after = eastbound ? x > 100 : x < -100;
          if (before) wasBefore.set(v.id, true);
          if (after && wasBefore.get(v.id)) { wasBefore.delete(v.id); through[eastbound ? 'east' : 'west']++; }
          maxWait = Math.max(maxWait, v.wait);
        }
        if (inE && inW) clash++;
        const ph = events.statuses()[0].phase;
        const m = /\((green[^)]*|all red[^)]*)\)/.exec(ph);
        if (m) sawGreen.add(m[1]);
      }
      expect(through.east).toBeGreaterThan(25);
      expect(through.west).toBeGreaterThan(25);
      expect(clash).toBeLessThan(control === 'lights' ? 1 : 15);
      expect(engine.counters.removedStuck).toBe(0);
      if (control === 'lights') {
        expect(sawGreen.has('green on the works side')).toBe(true);
        expect(sawGreen.has('green for oncoming traffic')).toBe(true);
        const sig = events.scene().filter((v) => v.kind === 'signal');
        expect(sig).toHaveLength(2);
        expect(maxWait).toBeLessThan(90);
      } else {
        expect(events.statuses()[0].phase).toMatch(/give way to oncoming/);
      }
    });
  }

  it('road closed on a single carriageway: closed both ways, traffic diverted round the loop, reopens when removed', () => {
    const roads = [
      road('main', [[-1400, 0], [1400, 0]], 'a-road'),
      road('loop', [[-700, 0], [-700, 500], [700, 500], [700, 0]], 'b-road'),
    ];
    const { g, engine, events } = setup(roads, [works(0, 2, { lanes: 'all', length: 250 })], 1, 5, [junction('w', -700, 0), junction('e', 700, 0)]);
    const middle = g.links.filter((l) => !l.ring && Math.min(...l.line.map((p) => p[0])) < 0 && Math.max(...l.line.map((p) => p[0])) > 0 && l.line.every((p) => Math.abs(p[1]) < 20));
    expect(middle).toHaveLength(2);
    expect(middle.every((l) => engine.isClosed(l.id))).toBe(true);
    let passing = 0;
    for (let k = 0; k < 15 * 60 * 10; k++) {
      engine.step(); events.update(0.1);
      // After the first minutes nobody drives through the works.
      if (k > 1800 && k % 10 === 0) {
        passing += engine.vehicles.filter((v) => !v.onPath && middle.some((l) => l.id === v.link) && Math.abs(pointXOf(g, v.link, v.s)) < 100).length;
      }
    }
    expect(events.statuses()[0].phase).toMatch(/Road closed both ways/);
    expect(passing).toBe(0);
    expect(engine.counters.removedStuck).toBeLessThan(5);
    expect(events.scene().filter((v) => v.kind === 'barrier').length).toBe(2);
    events.setDefs([]);
    expect(middle.some((l) => engine.isClosed(l.id))).toBe(false);
  });

  it('pausing stops the clock but the lights keep working; survives a rebuild', () => {
    const roads = [road('a', [[-1400, 0], [1400, 0]], 'a-road')];
    const def = works(0, 2, { length: 150, hours: 1 });
    const { engine, events } = setup(roads, [def]);
    for (let k = 0; k < 1200; k++) { engine.step(); events.update(0.1); }
    events.setDefs([{ ...def, paused: true }]);
    const t0 = events.statuses()[0].elapsed;
    const phases = new Set<string>();
    for (let k = 0; k < 3000; k++) { engine.step(); events.update(0.1); if (k % 10 === 0) phases.add(events.statuses()[0].phase); }
    expect(events.statuses()[0].elapsed).toBe(t0);
    expect(phases.size).toBeGreaterThan(1); // the lights changed
    // Rebuild: the works go back on the new network.
    const g2 = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: doc(roads) });
    const e2 = new TrafficEngine(g2, { seed: 9 });
    e2.adopt(engine.vehicles.map((v) => { const p = engine.pose(v); return { id: v.id, kind: v.kind, x: p.x, y: p.y, heading: p.heading, v: v.v }; }));
    const sw = proj.toLocal([BOUNDS[0], BOUNDS[1]]), ne = proj.toLocal([BOUNDS[2], BOUNDS[3]]);
    events.attach({ engine: e2, toLocal: proj.toLocal, bounds: [sw[0], sw[1], ne[0], ne[1]] });
    const east = eastOf(g2), west = westOf(g2);
    let clash = 0;
    for (let k = 0; k < 6000; k++) {
      e2.step(); events.update(0.1);
      if (k % 5) continue;
      const inE = e2.vehicles.some((v) => !v.onPath && v.link === east.id && Math.abs(v.s - 1400) < 70);
      const inW = e2.vehicles.some((v) => !v.onPath && v.link === west.id && Math.abs(1400 - v.s) < 70);
      if (inE && inW) clash++;
    }
    expect(clash).toBe(0);
    expect(events.scene().filter((v) => v.kind === 'signal')).toHaveLength(2);
    expect(e2.counters.removedStuck).toBe(0);
  });
});

/** x (local metres) of a point s along a link. */
function pointXOf(g: ReturnType<typeof buildRoadGraph>, link: number, s: number): number {
  const L = g.links[link];
  let acc = 0;
  for (let i = 1; i < L.line.length; i++) {
    const d = Math.hypot(L.line[i][0] - L.line[i - 1][0], L.line[i][1] - L.line[i - 1][1]);
    if (acc + d >= s) { const t = (s - acc) / d; return L.line[i - 1][0] + (L.line[i][0] - L.line[i - 1][0]) * t; }
    acc += d;
  }
  return L.line[L.line.length - 1][0];
}

const closure = (x: number, y: number, o: Partial<NonNullable<TrafficEventDef['closure']>> = {}, patch: Partial<TrafficEventDef> = {}): TrafficEventDef => ({
  id: 'r1', number: 1, type: 'closure', at: ll(x, y), road: '', paused: false, timing: 'realistic', seed: 2,
  closure: { which: 'both', reason: 'planned', hours: null, ...o }, ...patch,
});

describe('traffic events – road closures', () => {
  const loopRoads = () => [
    road('main', [[-1400, 0], [1400, 0]], 'a-road'),
    road('loop', [[-700, 0], [-700, 500], [700, 500], [700, 0]], 'b-road'),
  ];
  const loopJunctions = () => [junction('w', -700, 0), junction('e', 700, 0)];
  const middleOf = (g: ReturnType<typeof buildRoadGraph>) => g.links.filter((l) => !l.ring && Math.min(...l.line.map((p) => p[0])) < 0
    && Math.max(...l.line.map((p) => p[0])) > 0 && l.line.every((p) => Math.abs(p[1]) < 20));

  it('both ways: the stretch between the junctions closes, traffic goes round, the overlay shows it closed, removing it reopens', () => {
    const { g, engine, events } = setup(loopRoads(), [closure(200, 2)], 1, 5, loopJunctions());
    const middle = middleOf(g);
    expect(middle).toHaveLength(2);
    expect(middle.every((l) => engine.isClosed(l.id))).toBe(true);
    const density = new DensityTracker(g);
    const loop = g.links.filter((l) => l.line.some((p) => p[1] > 400));
    let inside = 0, onLoop = 0;
    for (let k = 0; k < 15 * 60 * 10; k++) {
      engine.step(); events.update(0.1); density.update(engine, 0.1);
      if (k < 2400 || k % 10) continue;
      // After the first few minutes nobody is on the closed stretch past the barriers.
      inside += engine.vehicles.filter((v) => !v.onPath && middle.some((l) => l.id === v.link) && v.s > 20).length;
      onLoop += engine.vehicles.filter((v) => !v.onPath && loop.some((l) => l.id === v.link)).length;
    }
    expect(inside).toBe(0);
    expect(onLoop).toBeGreaterThan(100);
    expect(engine.counters.removedStuck).toBeLessThan(5);
    expect(middle.every((l) => density.levels[l.id] === CLOSED_LEVEL)).toBe(true);
    const st = events.statuses()[0];
    expect(st.phase).toBe('Road closed both ways, traffic diverted');
    expect(st.remaining).toBeNull();
    expect(events.scene().filter((v) => v.kind === 'barrier')).toHaveLength(2);
    events.setDefs([]);
    expect(middle.some((l) => engine.isClosed(l.id))).toBe(false);
    for (let k = 0; k < 600; k++) { engine.step(); density.update(engine, 0.1); }
    expect(middle.some((l) => density.levels[l.id] === CLOSED_LEVEL)).toBe(false);
  });

  it('one way: only the direction under the click closes; the other keeps flowing through', () => {
    const { g, engine, events } = setup(loopRoads(), [closure(200, 2, { which: 'one' })], 1, 5, loopJunctions());
    const middle = middleOf(g);
    const east = middle.find((l) => l.line[l.line.length - 1][0] > l.line[0][0])!;
    const west = middle.find((l) => l !== east)!;
    expect(engine.isClosed(east.id)).toBe(true);
    expect(engine.isClosed(west.id)).toBe(false);
    let westThrough = 0;
    for (let k = 0; k < 10 * 60 * 10; k++) {
      engine.step(); events.update(0.1);
      if (k % 10 === 0) westThrough += engine.vehicles.filter((v) => !v.onPath && v.link === west.id && v.v > 3).length;
    }
    expect(westThrough).toBeGreaterThan(100);
    expect(events.statuses()[0].phase).toBe('Road closed eastbound, traffic diverted');
  });

  it('both ways on a dual carriageway closes both carriageways; a police closure has a police car with blue lights', () => {
    const { g, engine, events } = setup([road('a', [[-1400, 0], [1400, 0]], 'a-primary', true)], [closure(0, 7, { reason: 'police' })]);
    const both = g.links.filter((l) => l.line.every((p) => Math.abs(p[1]) < 20));
    expect(both).toHaveLength(2);
    expect(both.every((l) => engine.isClosed(l.id))).toBe(true);
    for (let k = 0; k < 600; k++) { engine.step(); events.update(0.1); }
    expect(events.statuses()[0].phase).toBe('Closed by police both ways, traffic diverted');
    expect(events.scene().filter((v) => v.kind === 'police' && v.blue)).toHaveLength(2);
  });

  it('reopens after the hours set; the clock stops while paused; survives a rebuild', () => {
    const roads = loopRoads();
    const def = closure(200, 2, { hours: 0.25 });
    const { engine, events } = setup(roads, [def], 1, 5, loopJunctions());
    for (let k = 0; k < 3000; k++) { engine.step(); events.update(0.1); }
    events.setDefs([{ ...def, paused: true }]);
    const t0 = events.statuses()[0].elapsed;
    for (let k = 0; k < 1000; k++) { engine.step(); events.update(0.1); }
    expect(events.statuses()[0].elapsed).toBe(t0);
    events.setDefs([def]);
    // Rebuild: closed again on the new network.
    const g2 = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: doc(roads, loopJunctions()) });
    const e2 = new TrafficEngine(g2, { seed: 9 });
    e2.adopt(engine.vehicles.map((v) => { const p = engine.pose(v); return { id: v.id, kind: v.kind, x: p.x, y: p.y, heading: p.heading, v: v.v }; }));
    const sw = proj.toLocal([BOUNDS[0], BOUNDS[1]]), ne = proj.toLocal([BOUNDS[2], BOUNDS[3]]);
    events.attach({ engine: e2, toLocal: proj.toLocal, bounds: [sw[0], sw[1], ne[0], ne[1]] });
    const middle = middleOf(g2);
    expect(middle.every((l) => e2.isClosed(l.id))).toBe(true);
    let doneAt = -1;
    for (let k = 0; k < 6000 && doneAt < 0; k++) { e2.step(); events.update(0.1); if (events.statuses()[0].state === 'done') doneAt = k; }
    expect(t0 + doneAt / 10).toBeCloseTo(900, -1);
    expect(middle.some((l) => e2.isClosed(l.id))).toBe(false);
    expect(events.scene()).toHaveLength(0);
  });
});
