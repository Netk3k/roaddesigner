import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { cross, sub } from '../src/core/geometry/polyline';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { buildRoadGraph } from '../src/sim/network/build';
import { decodeTileRoads, tilesBounds, type TileKey } from '../src/sim/network/tiles';
import type { RoadGraph } from '../src/sim/network/types';
import { idm, meetAlong, TrafficEngine } from '../src/sim/engine/engine';
import { VEHICLE_PARAMS } from '../src/sim/engine/vehicleTypes';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0], patch: Partial<Road['properties']> = {}): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, '', patch.dual), curved: false, ...patch }, structures: [],
});
const junction = (id: string, x: number, y: number, patch: Partial<Junction> = {}): Junction => ({
  id, name: '', position: ll(x, y), control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
  islandRadius: 9, markings: true, osmArms: [], excludedArms: [], ...patch,
});
const doc = (roads: Road[], junctions: Junction[] = []): DesignDocument => ({ roads, junctions, osmEdits: [] });
const BOUNDS: [number, number, number, number] = [...ll(-1000, -1000), ...ll(1000, 1000)] as [number, number, number, number];
const build = (d: DesignDocument) => buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: d });

/**
 * Real collisions inside junctions: two vehicles whose bodies are both over
 * the point where their movements cross, or side by side where they merge.
 */
function junctionCollisions(e: TrafficEngine, g: RoadGraph): number {
  let n = 0;
  for (const p of g.paths) {
    const A = e.onPath(p.id);
    if (!A.length) continue;
    for (const qi of p.conflicts) {
      if (qi < p.id) continue;
      const q = g.paths[qi];
      const B = e.onPath(qi);
      if (!B.length) continue;
      const merge = p.to === q.to && p.toLane === q.toLane;
      const atP = meetAlong(q.line, p.line, p.cum), atQ = meetAlong(p.line, q.line, q.cum);
      for (const a of A) for (const b of B) {
        if (merge) {
          const ra = p.length - a.s, rb = q.length - b.s;
          const ahead = ra < rb ? a : b;
          if (Math.abs(ra - rb) < ahead.p.length - 0.5) n++;
        } else if (a.s - a.p.length < atP - 0.5 && a.s > atP + 0.5 && b.s - b.p.length < atQ - 0.5 && b.s > atQ + 0.5) n++;
      }
    }
  }
  return n;
}

/**
 * Run the engine and check the safety rules after every step:
 *  - vehicles in the same lane never overlap,
 *  - two vehicles are never in conflicting junction movements at once,
 *  - nobody enters a junction on red,
 *  - nobody drives faster than its limit allows.
 */
function run(g: RoadGraph, seconds: number, density = 1, seed = 7) {
  // A set flow, whatever the queues: these check junction behaviour, not demand.
  const e = new TrafficEngine(g, { seed, density, respondToDelay: false });
  e.populate();
  const report = { overlaps: 0, conflicts: 0, redRuns: 0, speeding: 0, maxVehicles: 0, bad: 0 };
  const onPathBefore = new Set<number>();
  const steps = Math.round(seconds / 0.1);
  for (let k = 0; k < steps; k++) {
    e.step();
    report.maxVehicles = Math.max(report.maxVehicles, e.vehicles.length);
    report.conflicts += junctionCollisions(e, g);
    for (const v of e.vehicles) {
      if (!Number.isFinite(v.s) || !Number.isFinite(v.v)) report.bad++;
      const limit = v.onPath ? Math.min(g.links[g.paths[v.path].from].speed, g.links[g.paths[v.path].to].speed) : g.links[v.link].speed;
      if (v.v > limit * 1.1 + 0.5) report.speeding++;
      if (v.onPath && !onPathBefore.has(v.id) && e.signalOf(g.paths[v.path].from) === 'red') report.redRuns++;
    }
    onPathBefore.clear();
    for (const v of e.vehicles) if (v.onPath) onPathBefore.add(v.id);
    // Same-lane overlaps.
    const byTrack = new Map<number, typeof e.vehicles>();
    for (const v of e.vehicles) byTrack.set(v.track, [...(byTrack.get(v.track) ?? []), v]);
    for (const list of byTrack.values()) {
      list.sort((a, b) => a.s - b.s);
      for (let i = 1; i < list.length; i++) if (list[i].s - list[i].p.length < list[i - 1].s - 0.05) report.overlaps++;
    }
  }
  return { e, report };
}

describe('car-following (Intelligent Driver Model)', () => {
  it('accelerates on a free road and stops smoothly behind a stopped vehicle', () => {
    const p = VEHICLE_PARAMS.car;
    expect(idm(0, 13, Infinity, 0, p)).toBeCloseTo(p.accel);
    let v = 13, gap = 120, minAcc = 0;
    for (let t = 0; t < 600; t++) {
      const a = idm(v, 13, gap, v, p);
      minAcc = Math.min(minAcc, a);
      const nv = Math.max(0, v + a * 0.1);
      gap -= (v + nv) * 0.05;
      v = nv;
    }
    expect(v).toBeLessThan(0.05);
    expect(gap).toBeGreaterThan(p.minGap * 0.8);
    expect(gap).toBeLessThan(p.minGap * 1.6);
    expect(minAcc).toBeGreaterThan(-p.brake * 1.6); // no emergency stop needed
  });
});

describe('traffic engine – designed roads', () => {
  it('a plain road: traffic flows both ways at the limit without overlapping', () => {
    const g = build(doc([road('r', [[-500, 0], [500, 0]], 'a-road')]));
    const { e, report } = run(g, 120);
    expect(report.overlaps + report.bad + report.speeding).toBe(0);
    expect(e.counters.arrived).toBeGreaterThan(5);
    expect(e.counters.removedStuck).toBe(0);
    expect(e.vehicles.length).toBeGreaterThan(e.targetCount * 0.6);
    // Keep left: eastbound vehicles are north of the centre line.
    for (const v of e.vehicles) {
      const pose = e.pose(v);
      const east = Math.cos(pose.heading) > 0;
      expect(east ? pose.y > 0 : pose.y < 0).toBe(true);
    }
  });

  it('a priority T-junction: the side road gives way, nobody collides, every exit is used', () => {
    // (Collisions = two vehicles over the same crossing or merge point at once.)
    const g = build(doc([
      road('main', [[-400, 0], [400, 0]], 'a-road'),
      road('side', [[0, -400], [0, 0]], 'country'),
    ], [junction('j', 0, 0)]));
    const { e, report } = run(g, 300, 1.5);
    expect(report.conflicts).toBe(0);
    expect(report.overlaps + report.bad).toBe(0);
    expect(e.counters.removedStuck).toBe(0);
    expect(e.counters.arrived).toBeGreaterThan(40);
  });

  it('a ghost island: the main road gets a right-turn lane each way, only right-turners use it, and nobody collides', () => {
    const g = build(doc([
      road('main', [[-400, 0], [400, 0]], 'a-road'),
      road('side', [[0, -400], [0, 0]], 'country'),
      road('north', [[0, 400], [0, 0]], 'country'),
    ], [junction('j', 0, 0, { ghostIsland: true })]));
    const pockets = g.links.filter((l) => l.pocket);
    // One pocket each way, two lanes wide, into the junction.
    expect(pockets.length).toBe(2);
    for (const l of pockets) expect(l.lanes).toBe(2);
    // From a pocket, the offside lane only turns right; carrying on keeps to lane 0.
    for (const p of g.paths.filter((q) => g.links[q.from].pocket)) {
      if (p.fromLane === 1) expect(p.turn).toBe('right');
      if (p.turn === 'straight') expect(p.fromLane).toBe(0);
    }
    expect(g.paths.some((p) => g.links[p.from].pocket && p.turn === 'right' && p.fromLane === 1)).toBe(true);
    const { e, report } = run(g, 300, 1.5);
    expect(report.conflicts).toBe(0);
    expect(report.overlaps + report.bad).toBe(0);
    expect(e.counters.removedStuck).toBe(0);
    expect(e.counters.arrived).toBeGreaterThan(40);
  });

  it('traffic signals: nobody enters on red, and every approach gets through', () => {
    const g = build(doc([
      road('ew', [[-400, 0], [400, 0]], 'a-road'),
      road('ns', [[0, -400], [0, 400]], 'b-road'),
    ], [junction('s', 0, 0, { control: 'signals' })]));
    const e = new TrafficEngine(g, { seed: 3, density: 1.5 });
    e.populate();
    const node = g.nodes.find((n) => n.junctionId === 's')!;
    const through = new Map<number, number>(node.in.map((l) => [l, 0]));
    const seen = new Set<number>();
    let redRuns = 0, conflicts = 0;
    for (let k = 0; k < 3000; k++) {
      e.step();
      for (const v of e.vehicles) {
        if (!v.onPath || seen.has(v.id)) continue;
        const P = g.paths[v.path];
        if (P.node !== node.id) continue;
        seen.add(v.id);
        through.set(P.from, through.get(P.from)! + 1);
        if (e.signalOf(P.from) === 'red' && v.s > 1.5) redRuns++;
      }
      conflicts += junctionCollisions(e, g);
    }
    expect(redRuns).toBe(0);
    expect(conflicts).toBe(0);
    for (const n of through.values()) expect(n).toBeGreaterThan(5);
    expect(e.counters.removedStuck).toBe(0);
  });

  it('a roundabout: traffic circulates clockwise and entries give way', () => {
    const g = build(doc([
      road('ew', [[-400, 0], [400, 0]], 'a-road'),
      road('ns', [[0, -400], [0, 400]], 'b-road'),
    ], [junction('r', 0, 0, { control: 'roundabout', roundaboutRadius: 22, islandRadius: 12 })]));
    const { e, report } = run(g, 300, 1.5);
    expect(report.conflicts).toBe(0);
    expect(report.overlaps + report.bad).toBe(0);
    expect(e.counters.removedStuck).toBe(0);
    expect(e.counters.arrived).toBeGreaterThan(40);
    // Everyone on the ring goes clockwise.
    const e2 = new TrafficEngine(g, { seed: 9, density: 1.5 });
    e2.populate();
    let onRing = 0;
    for (let k = 0; k < 1500; k++) {
      e2.step();
      for (const v of e2.vehicles) {
        if (v.onPath || !g.links[v.link].ring) continue;
        const pose = e2.pose(v);
        expect(cross([pose.x, pose.y], [Math.cos(pose.heading), Math.sin(pose.heading)])).toBeLessThan(0);
        onRing++;
      }
    }
    expect(onRing).toBeGreaterThan(100);
  });

  it('a motorway with an off-slip: lanes are used, leaving traffic moves to the nearside lane', () => {
    const g = build(doc([
      road('m', [[-1500, 0], [1500, 0]], 'motorway', { dual: true }),
      road('slip', [[300, 0], [420, 30], [600, 90]], 'slip'),
    ]));
    const { e, report } = run(g, 200, 1.2);
    expect(report.overlaps + report.bad + report.conflicts).toBe(0);
    expect(e.counters.laneChanges).toBeGreaterThan(10);
    // Everyone driving onto the slip does so from lane 0 (keep left).
    const slipLinks = new Set(g.links.filter((l) => l.spec.refId === 'slip').map((l) => l.id));
    const ok = g.paths.filter((p) => slipLinks.has(p.to) && g.links[p.from].spec.refId === 'm');
    expect(ok.length).toBeGreaterThan(0);
    expect(ok.every((p) => p.fromLane === 0)).toBe(true);
    // Lanes 1 and 2 carry traffic too.
    const lanesUsed = new Set(e.vehicles.filter((v) => !v.onPath && g.links[v.link].spec.refId === 'm').map((v) => v.lane));
    expect(lanesUsed.size).toBeGreaterThanOrEqual(2);
    expect(e.counters.removedStuck).toBe(0);
  });

  it('is reproducible for a given seed', () => {
    const g = build(doc([
      road('main', [[-400, 0], [400, 0]], 'a-road'),
      road('side', [[0, -400], [0, 0]], 'country'),
    ], [junction('j', 0, 0)]));
    const a = run(g, 60, 1, 42).e, b = run(g, 60, 1, 42).e;
    expect(a.vehicles.map((v) => [v.id, v.s.toFixed(3)])).toEqual(b.vehicles.map((v) => [v.id, v.s.toFixed(3)]));
  });
});

describe('traffic engine – real map tiles', () => {
  const tiles: TileKey[] = [{ x: 8108, y: 5368 }, { x: 8109, y: 5368 }, { x: 8108, y: 5369 }, { x: 8109, y: 5369 }];
  const osmRoads = tiles.flatMap((t) => decodeTileRoads(fs.readFileSync(new URL(`./fixtures/tiles/14_${t.x}_${t.y}.pbf`, import.meta.url)), t));
  const bounds = tilesBounds(tiles);
  const origin: LngLat = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
  const g = buildRoadGraph({ origin, bounds, osmRoads, doc: { roads: [], junctions: [], osmEdits: [] } });

  it('drives a whole town quickly, without collisions or gridlock', () => {
    const e = new TrafficEngine(g, { seed: 5, density: 1 });
    const t0 = performance.now();
    e.populate();
    let conflicts = 0;
    for (let k = 0; k < 1200; k++) {
      e.step();
      if (k % 5 === 0) conflicts += junctionCollisions(e, g);
    }
    const ms = performance.now() - t0;
    // 2 simulated minutes of a few hundred vehicles in well under real time.
    expect(ms).toBeLessThan(8000);
    expect(e.vehicles.length).toBeGreaterThan(e.targetCount * 0.6);
    expect(e.counters.arrived).toBeGreaterThan(50);
    expect(e.counters.removedStuck).toBeLessThan(e.counters.arrived * 0.05 + 2);
    expect(conflicts).toBe(0);
    const [x0, y0, x1, y1] = g.bounds;
    for (const v of e.vehicles) {
      const p = e.pose(v);
      expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
      expect(p.x > x0 - 50 && p.x < x1 + 50 && p.y > y0 - 50 && p.y < y1 + 50).toBe(true);
    }
    console.log(`real tiles: ${e.vehicles.length} vehicles (target ${e.targetCount}), arrived ${e.counters.arrived}, stuck ${e.counters.removedStuck}, lane changes ${e.counters.laneChanges}, ${ms.toFixed(0)} ms`);
  });

  /** Every same-lane pair that overlaps (bodies on the same track). */
  const overlaps = (e: TrafficEngine) => {
    const byTrack = new Map<number, TrafficEngine['vehicles']>();
    for (const v of e.vehicles) byTrack.set(v.track, [...(byTrack.get(v.track) ?? []), v]);
    let n = 0;
    for (const list of byTrack.values()) {
      list.sort((a, b) => a.s - b.s);
      for (let i = 1; i < list.length; i++) if (list[i].s - list[i].p.length < list[i - 1].s - 0.05) n++;
    }
    return n;
  };
  const carried = (e: TrafficEngine, from: ReturnType<typeof createLocalProjection>, to: ReturnType<typeof createLocalProjection>) =>
    e.vehicles.map((v) => {
      const p = e.pose(v);
      const [x, y] = to.toLocal(from.toLngLat([p.x, p.y]));
      return { id: v.id, kind: v.kind, x, y, heading: p.heading, v: v.v };
    });

  it('carries traffic over when the network is rebuilt (design change), lane and speed kept', () => {
    const a = new TrafficEngine(g, { seed: 3, density: 1 });
    a.populate();
    for (let k = 0; k < 300; k++) a.step();
    const pr = createLocalProjection(origin);
    const before = new Map(a.vehicles.map((v) => [v.id, v]));
    const b = new TrafficEngine(g, { seed: 4, density: 1 });
    const placed = b.adopt(carried(a, pr, pr));
    // Only vehicles in the middle of a junction can be lost.
    expect(placed).toBeGreaterThan(a.vehicles.length * 0.85);
    let sameLane = 0, linkCount = 0;
    for (const v of b.vehicles) {
      const o = before.get(v.id)!;
      expect(o.kind).toBe(v.kind);
      expect(v.v).toBeLessThanOrEqual(o.v + 1e-6);
      if (!o.onPath) { linkCount++; if (o.link === v.link && o.lane === v.lane && Math.abs(o.s - v.s) < 0.5) sameLane++; }
    }
    expect(sameLane).toBeGreaterThan(linkCount * 0.95);
    expect(overlaps(b)).toBe(0);
    let conflicts = 0;
    for (let k = 0; k < 600; k++) { b.step(); if (k % 5 === 0) conflicts += junctionCollisions(b, g); }
    expect(conflicts).toBe(0);
    expect(overlaps(b)).toBe(0);
    expect(b.counters.removedStuck).toBeLessThan(5);
  });

  it('carries traffic over into a moved area: vehicles still inside keep driving', () => {
    const a = new TrafficEngine(g, { seed: 8, density: 1 });
    a.populate();
    for (let k = 0; k < 200; k++) a.step();
    // The western half of the area only.
    const half = [tiles[0], tiles[2]];
    const hb = tilesBounds(half);
    const ho: LngLat = [(hb[0] + hb[2]) / 2, (hb[1] + hb[3]) / 2];
    const h = buildRoadGraph({ origin: ho, bounds: hb, osmRoads: half.flatMap((t) => decodeTileRoads(fs.readFileSync(new URL(`./fixtures/tiles/14_${t.x}_${t.y}.pbf`, import.meta.url)), t)), doc: { roads: [], junctions: [], osmEdits: [] } });
    const b = new TrafficEngine(h, { seed: 9, density: 1 });
    const cars = carried(a, createLocalProjection(origin), createLocalProjection(ho));
    const inside = cars.filter((c) => c.x > h.bounds[0] + 5 && c.x < h.bounds[2] - 5 && c.y > h.bounds[1] + 5 && c.y < h.bounds[3] - 5).length;
    const placed = b.adopt(cars);
    expect(placed).toBeGreaterThan(inside * 0.8);
    expect(placed).toBeLessThanOrEqual(inside + 5);
    expect(overlaps(b)).toBe(0);
    for (let k = 0; k < 300; k++) b.step();
    expect(overlaps(b)).toBe(0);
    expect(b.counters.removedStuck).toBeLessThan(5);
  });
});

describe('traffic discipline', () => {
  it('finds real roundabouts in the tiles: traffic on the circle has priority, joining traffic gives way', () => {
    // The A390 at Gloweth, Truro: two real roundabouts that used to lock up.
    const tiles: TileKey[] = [];
    for (const x of [7958, 7959, 7960]) for (const y of [5536, 5537, 5538]) tiles.push({ x, y });
    const osmRoads = tiles.flatMap((t) => decodeTileRoads(fs.readFileSync(new URL(`./fixtures/tiles/14_${t.x}_${t.y}.pbf`, import.meta.url)), t));
    const bounds = tilesBounds(tiles);
    const origin: LngLat = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
    const g = buildRoadGraph({ origin, bounds, osmRoads, doc: { roads: [], junctions: [], osmEdits: [] } });
    const p = createLocalProjection(origin);
    const near = (ll: LngLat, r: number) => { const c = p.toLocal(ll); return (xy: [number, number]) => Math.hypot(xy[0] - c[0], xy[1] - c[1]) < r; };
    const atGloweth = near([-5.1192, 50.2643], 60);
    const ringNodes = g.nodes.filter((n) => n.control === 'roundabout' && atGloweth(n.xy));
    expect(ringNodes.length).toBeGreaterThanOrEqual(3);
    for (const n of ringNodes) {
      for (const l of n.in) expect(g.links[l].yields).toBe(!g.links[l].ring);
    }
    // Going round runs clockwise (UK).
    const ring = g.links.filter((l) => l.ring && atGloweth(l.line[0]));
    let area = 0;
    for (const l of ring) for (let i = 1; i < l.line.length; i++) area += l.line[i - 1][0] * l.line[i][1] - l.line[i][0] * l.line[i - 1][1];
    expect(area).toBeLessThan(0);

    // A busy ten minutes: the roundabouts keep flowing.
    const e = new TrafficEngine(g, { seed: 3, density: 1.2 });
    e.populate();
    let conflicts = 0;
    for (let k = 0; k < 6000; k++) {
      e.step();
      if (k % 5 === 0) conflicts += junctionCollisions(e, g);
    }
    expect(conflicts).toBe(0);
    expect(e.counters.removedStuck).toBeLessThan(20);
    expect(e.counters.arrived).toBeGreaterThan(450);
  }, 60000);

  it('a roundabout placed over a real junction: one ring, in order, and nobody is held on it', () => {
    // The junctions the roundabout swallows used to be left inside the ring as
    // nodes of their own: their roads became extra arms out of order, whose
    // ring links ran almost all the way round over the others. Traffic on them
    // could not see each other (a car drawn through a lorry), and the ring
    // locked up behind a lorry that joining traffic kept cutting up.
    const tiles: TileKey[] = [];
    for (const x of [7958, 7959, 7960]) for (const y of [5536, 5537, 5538]) tiles.push({ x, y });
    const osmRoads = tiles.flatMap((t) => decodeTileRoads(fs.readFileSync(new URL(`./fixtures/tiles/14_${t.x}_${t.y}.pbf`, import.meta.url)), t));
    const bounds = tilesBounds(tiles);
    const origin: LngLat = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
    const at = (position: LngLat, R: number, I: number) => {
      const j = junction('rb', 0, 0, { position, control: 'roundabout', roundaboutRadius: R, islandRadius: I });
      return buildRoadGraph({ origin, bounds, osmRoads, doc: { roads: [], junctions: [j], osmEdits: [] } });
    };
    const spots: LngLat[] = [[-5.140126, 50.270382], [-5.140373, 50.270461], [-5.134397, 50.26886], [-5.119283, 50.265227]];
    for (const position of spots) for (const [R, I] of [[25, 14], [40, 28]]) {
      const g = at(position, R, I);
      const ring = g.links.filter((l) => l.ring && g.nodes[l.from].junctionId === 'rb');
      const round = ring.reduce((a, l) => a + l.length, 0);
      expect(Math.abs(round - Math.PI * (R + I))).toBeLessThan(2); // once round, no more
      for (const l of ring) expect(l.length).toBeLessThan(Math.PI * (R + I) * 0.6);
    }
    // Busy, with lorries: nobody on the ring waits there for long.
    const g = at(spots[1], 25, 14);
    const e = new TrafficEngine(g, { seed: 2, density: 2 });
    e.populate();
    let longest = 0, conflicts = 0;
    for (let k = 0; k < 6000; k++) {
      e.step();
      if (k % 5 === 0) conflicts += junctionCollisions(e, g);
      for (const v of e.vehicles) {
        const L = g.links[v.onPath ? g.paths[v.path].from : v.link];
        if (L.ring && g.nodes[L.from].junctionId === 'rb') longest = Math.max(longest, v.wait);
      }
    }
    expect(conflicts).toBe(0);
    expect(longest).toBeLessThan(30);
  }, 60000);

  it('joins a motorway from a slip road at speed, without stopping or touching anyone', () => {
    const bounds: [number, number, number, number] = [...ll(-2600, -800), ...ll(2600, 800)] as [number, number, number, number];
    // A slip drawn to the motorway's centreline, as the drawing tool stores it.
    const g = buildRoadGraph({ origin: O, bounds, osmRoads: [], doc: doc([
      road('m', [[-2500, 0], [2500, 0]], 'motorway', { dual: true }),
      road('slip', [[-700, 160], [-300, 60], [0, 0]], 'slip'),
    ]) });
    const slip = new Set(g.links.filter((l) => l.spec.refId === 'slip').map((l) => l.id));
    const join = g.paths.find((q) => slip.has(q.from) && g.links[q.to].spec.refId === 'm')!;
    // It tapers into lane 1 (the nearside lane) and only merges with lane 1's traffic.
    expect(join.toLane).toBe(0);
    expect(g.links[join.from].yields).toBe(true);
    expect(join.conflicts.every((q) => g.paths[q].to === join.to && g.paths[q].toLane === 0)).toBe(true);
    expect(join.line[0][1]).toBeGreaterThan(g.links[join.to].line[0][1]);

    const e = new TrafficEngine(g, { seed: 3, density: 1 });
    e.populate();
    const slowest = new Map<number, number>();
    const merged = new Set<number>();
    let stopped = 0, speed = 0, overlaps = 0;
    for (let k = 0; k < 6000; k++) {
      e.step();
      for (const v of e.vehicles) {
        if (!v.onPath && v.link === join.from && g.links[v.link].length - v.s < 80) slowest.set(v.id, Math.min(slowest.get(v.id) ?? 99, v.v));
        if (v.onPath && v.path === join.id && !merged.has(v.id)) {
          merged.add(v.id);
          if ((slowest.get(v.id) ?? v.v) < 1) stopped++;
          speed += v.v;
        }
      }
      if (k % 5 === 0) overlaps += junctionCollisions(e, g);
    }
    expect(merged.size).toBeGreaterThan(25);
    expect(stopped / merged.size).toBeLessThan(0.15);
    expect(speed / merged.size).toBeGreaterThan(40 * 0.447); // joins at over 40 mph
    expect(overlaps).toBe(0);
  }, 60000);

  it('any road drawn into a motorway the way a slip road is joins it like one: at speed, into lane 1, without waiting for an empty road', () => {
    // (Only slip roads used to be steered beside lane 1: an A road drawn to
    // the motorway's centreline joined across all its lanes, and its drivers
    // waited for every lane to be empty.)
    const bounds: [number, number, number, number] = [...ll(-2600, -800), ...ll(2600, 800)] as [number, number, number, number];
    for (const [type, patch] of [['a-road', {}], ['a-primary', { oneway: true, lanes: 2 }]] as const) {
      const g = buildRoadGraph({ origin: O, bounds, osmRoads: [], doc: doc([
        road('m', [[-2500, 0], [2500, 0]], 'motorway', { dual: true }),
        road('a', [[1500, -60], [600, -40], [0, 0]], type, patch),
      ]) });
      const aL = new Set(g.links.filter((l) => l.spec.refId === 'a').map((l) => l.id));
      const joins = g.paths.filter((q) => aL.has(q.from) && g.links[q.to].spec.refId === 'm');
      expect(joins.length).toBeGreaterThan(0);
      for (const q of joins) {
        expect(q.toLane).toBe(0);
        expect(q.conflicts.every((c) => g.paths[c].toLane === 0 && g.paths[c].to === q.to)).toBe(true);
      }
      const jset = new Set(joins.map((q) => q.id));
      const e = new TrafficEngine(g, { seed: 3, density: 1 });
      e.populate();
      const slowest = new Map<number, number>();
      const merged = new Set<number>();
      let stopped = 0, speed = 0, overlaps = 0;
      for (let k = 0; k < 6000; k++) {
        e.step();
        for (const v of e.vehicles) {
          if (!v.onPath && aL.has(v.link) && g.links[v.link].length - v.s < 120 && g.links[v.route[v.ri + 1]]?.spec.refId === 'm') slowest.set(v.id, Math.min(slowest.get(v.id) ?? 99, v.v));
          if (v.onPath && jset.has(v.path) && !merged.has(v.id)) {
            merged.add(v.id);
            if ((slowest.get(v.id) ?? v.v) < 1) stopped++;
            speed += v.v;
          }
        }
        if (k % 5 === 0) overlaps += junctionCollisions(e, g);
      }
      expect(merged.size).toBeGreaterThan(20);
      expect(stopped / merged.size).toBeLessThan(0.15);
      expect(speed / merged.size).toBeGreaterThan(40 * 0.447);
      expect(overlaps).toBe(0);
    }
  }, 60000);
});

void sub;

describe('lane discipline on dual carriageways', () => {
  const bounds: [number, number, number, number] = [...ll(-2600, -800), ...ll(2600, 800)] as [number, number, number, number];

  it('main-road drivers move out a lane for traffic joining from a slip road, so joiners rarely stop even when busy', () => {
    const g = buildRoadGraph({ origin: O, bounds, osmRoads: [], doc: doc([
      road('m', [[-2500, 0], [2500, 0]], 'motorway', { dual: true }),
      road('slip', [[-700, 160], [-300, 60], [0, 0]], 'slip'),
    ]) });
    const slip = new Set(g.links.filter((l) => l.spec.refId === 'slip').map((l) => l.id));
    const join = g.paths.find((q) => slip.has(q.from) && g.links[q.to].spec.refId === 'm')!;
    const e = new TrafficEngine(g, { seed: 3, density: 1.5 });
    e.populate();
    const slowest = new Map<number, number>();
    const merged = new Set<number>();
    let stopped = 0, overlaps = 0;
    for (let k = 0; k < 9000; k++) {
      e.step();
      for (const v of e.vehicles) {
        if (!v.onPath && v.link === join.from && g.links[v.link].length - v.s < 120) slowest.set(v.id, Math.min(slowest.get(v.id) ?? 99, v.v));
        if (v.onPath && v.path === join.id && !merged.has(v.id)) {
          merged.add(v.id);
          if ((slowest.get(v.id) ?? v.v) < 1) stopped++;
        }
      }
      if (k % 5 === 0) overlaps += junctionCollisions(e, g);
    }
    expect(merged.size).toBeGreaterThan(50);
    expect(stopped / merged.size).toBeLessThan(0.12);
    expect(overlaps).toBe(0);
  }, 60000);

  it('a driver who has just been overtaken does not pull out when the overtaker moves back in ahead', () => {
    const g = buildRoadGraph({ origin: O, bounds, osmRoads: [], doc: doc([road('m', [[-2500, 0], [2500, 0]], 'motorway', { dual: true })]) });
    const e = new TrafficEngine(g, { seed: 4, density: 1.2 });
    e.populate();
    const lane = new Map<number, number>();
    const cutIn = new Map<number, number>();
    let cuts = 0, reactive = 0;
    for (let k = 0; k < 18000; k++) {
      e.step();
      const t = k / 10;
      for (const v of e.vehicles) {
        if (v.onPath) continue;
        const was = lane.get(v.id);
        if (was === 1 && v.lane === 0) {
          for (const b of e.vehicles) if (b !== v && !b.onPath && b.link === v.link && b.lane === 0 && b.s < v.s && v.s - b.s < 40) { cutIn.set(b.id, t); cuts++; }
        }
        if (was === 0 && v.lane === 1 && t - (cutIn.get(v.id) ?? -99) < 6) reactive++;
        lane.set(v.id, v.lane);
      }
    }
    expect(cuts).toBeGreaterThan(300);
    expect(reactive).toBeLessThanOrEqual(3);
  }, 60000);
});
