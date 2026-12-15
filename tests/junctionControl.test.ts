import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { dot, type XY } from '../src/core/geometry/polyline';
import { buildJunctionShapes, junctionArms } from '../src/core/network/junctionGeometry';
import { signalStages, turnOf } from '../src/core/network/junctionTurns';
import { createRoadProperties } from '../src/core/roadPresets';
import { turnKey, type DesignDocument, type Junction, type LngLat, type Road } from '../src/core/types';
import { signalHeadFeatures } from '../src/map/layers/signalHeads';
import { TrafficEngine } from '../src/sim/engine/engine';
import { buildRoadGraph } from '../src/sim/network/build';
import type { RoadGraph, SimLink } from '../src/sim/network/types';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0]): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, ''), curved: false }, structures: [],
});
const junction = (patch: Partial<Junction> = {}): Junction => ({
  id: 'j', name: '', position: ll(0, 0), control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
  islandRadius: 9, markings: true, osmArms: [], excludedArms: [], ...patch,
});
const ROADS = [road('ew', [[-400, 0], [400, 0]], 'a-road'), road('ns', [[0, -400], [0, 400]], 'b-road')];
const doc = (j: Junction): DesignDocument => ({ roads: ROADS, junctions: [j], osmEdits: [] });
const BOUNDS = [...ll(-1000, -1000), ...ll(1000, 1000)] as [number, number, number, number];
const build = (d: DesignDocument) => buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: d });

const arms = junctionArms(junction(), ROADS);
const armTowards = (d: XY) => arms.find((a) => dot(a.dir, d) > 0.9)!;
const SOUTH = armTowards([0, -1]), EAST = armTowards([1, 0]), NORTH = armTowards([0, 1]), WEST = armTowards([-1, 0]);
const endDir = (L: SimLink): XY => { const a = L.line[L.line.length - 2], b = L.line[L.line.length - 1]; const d = Math.hypot(b[0] - a[0], b[1] - a[1]); return [(b[0] - a[0]) / d, (b[1] - a[1]) / d]; };
const startDir = (L: SimLink): XY => { const a = L.line[0], b = L.line[1]; const d = Math.hypot(b[0] - a[0], b[1] - a[1]); return [(b[0] - a[0]) / d, (b[1] - a[1]) / d]; };

/** Movements through the junction, as [direction in, direction out]. */
function movements(g: RoadGraph): [XY, XY][] {
  const node = g.nodes.find((n) => n.junctionId === 'j')!;
  return g.paths.filter((p) => p.node === node.id).map((p) => [endDir(g.links[p.from]), startDir(g.links[p.to])]);
}
const has = (m: [XY, XY][], din: XY, dout: XY) => m.some(([a, b]) => dot(a, din) > 0.9 && dot(b, dout) > 0.9);

describe('junction turns', () => {
  it('names turns for traffic keeping left', () => {
    expect(turnOf(SOUTH, EAST)).toBe('right');
    expect(turnOf(SOUTH, WEST)).toBe('left');
    expect(turnOf(SOUTH, NORTH)).toBe('ahead');
    expect(turnOf(EAST, SOUTH)).toBe('left');
  });

  it('a prohibited turn has no movement in the traffic graph; the others stay', () => {
    const before = movements(build(doc(junction())));
    expect(has(before, [0, 1], [1, 0])).toBe(true);
    const banned = junction({ bannedTurns: [turnKey(SOUTH.id, EAST.id)] });
    const after = movements(build(doc(banned)));
    // Northbound from the south arm: no right turn into the east arm…
    expect(has(after, [0, 1], [1, 0])).toBe(false);
    // …but ahead and left still go, and every other approach is untouched.
    expect(has(after, [0, 1], [0, 1])).toBe(true);
    expect(has(after, [0, 1], [-1, 0])).toBe(true);
    expect(has(after, [0, -1], [1, 0])).toBe(true);
    expect(after.length).toBe(before.length - 1);
  });

  it('traffic still flows with turns prohibited, and nobody makes them', () => {
    const banned = junction({ control: 'signals', bannedTurns: [turnKey(SOUTH.id, EAST.id), turnKey(WEST.id, NORTH.id)] });
    const g = build(doc(banned));
    const e = new TrafficEngine(g, { seed: 5, density: 1.2 });
    e.populate();
    for (let k = 0; k < 2000; k++) e.step();
    expect(e.counters.arrived).toBeGreaterThan(20);
    expect(e.counters.removedStuck).toBe(0);
  });
});

/** Seconds each in-link of the junction shows green, over one run. */
function greenTimes(g: RoadGraph, seconds: number): Map<number, number> {
  const node = g.nodes.find((n) => n.junctionId === 'j')!;
  const e = new TrafficEngine(g, { seed: 1, density: 0 });
  const t = new Map(node.in.map((l) => [l, 0]));
  const dt = 0.25;
  for (let s = 0; s < seconds; s += dt) {
    e.advance(dt);
    for (const l of node.in) if (e.signalOf(l) === 'green') t.set(l, t.get(l)! + dt);
  }
  return t;
}
const linkFrom = (g: RoadGraph, d: XY) => g.nodes.find((n) => n.junctionId === 'j')!.in.find((l) => dot(endDir(g.links[l]), d) > 0.9)!;

describe('traffic-light timings', () => {
  it('default timings: two stages of 18 s green, 3 s amber, 2 s all-red', () => {
    const g = build(doc(junction({ control: 'signals' })));
    const node = g.nodes.find((n) => n.junctionId === 'j')!;
    expect(node.phases!.length).toBe(2);
    expect(node.greens).toEqual([18, 18]);
    // Over 10 cycles of 46 s each approach shows green 18 s a cycle.
    const t = greenTimes(g, 460);
    for (const v of t.values()) expect(v / 10).toBeCloseTo(18, 0);
  });

  it('a longer green for one road lengthens its stage (and the cycle)', () => {
    const g = build(doc(junction({ control: 'signals', signals: { phasing: 'opposite', green: { [SOUTH.id]: 30 }, allRed: 2 } })));
    const node = g.nodes.find((n) => n.junctionId === 'j')!;
    expect([...node.greens!].sort()).toEqual([18, 30]);
    const cycle = 30 + 18 + 2 * (3 + 2);
    const t = greenTimes(g, cycle * 10);
    // North–south share the longer green; east–west keep 18 s.
    expect(t.get(linkFrom(g, [0, 1]))! / 10).toBeCloseTo(30, 0);
    expect(t.get(linkFrom(g, [0, -1]))! / 10).toBeCloseTo(30, 0);
    expect(t.get(linkFrom(g, [1, 0]))! / 10).toBeCloseTo(18, 0);
  });

  it('one approach at a time: a stage per road, never two greens at once', () => {
    const g = build(doc(junction({ control: 'signals', signals: { phasing: 'each', green: {}, allRed: 3 } })));
    const node = g.nodes.find((n) => n.junctionId === 'j')!;
    expect(node.phases!.length).toBe(4);
    expect(node.allRed).toBe(3);
    const e = new TrafficEngine(g, { seed: 1, density: 0 });
    let both = 0;
    for (let s = 0; s < 200; s += 0.25) {
      e.advance(0.25);
      if (node.in.filter((l) => e.signalOf(l) !== 'red').length > 1) both++;
    }
    expect(both).toBe(0);
    expect(signalStages(arms, 'each').length).toBe(4);
    expect(signalStages(arms, 'opposite').length).toBe(2);
  });
});

describe('signal heads on the map', () => {
  it('a head at each approach of a signal junction, none at a priority junction', () => {
    const sig = junction({ control: 'signals' });
    expect(buildJunctionShapes(sig, junctionArms(sig, ROADS, proj)).signals.length).toBe(4);
    expect(buildJunctionShapes(junction(), arms).signals.length).toBe(0);
    const fc = signalHeadFeatures(doc(sig), { [`j|${SOUTH.id}`]: 2 });
    expect(fc.features.length).toBe(4);
    const lamps = fc.features.map((f) => f.properties!.lamp).sort();
    expect(lamps).toEqual([-1, -1, -1, 2]);
  });

  it('every approach into the junction is matched to its drawn head', () => {
    const g = build(doc(junction({ control: 'signals' })));
    const node = g.nodes.find((n) => n.junctionId === 'j')!;
    const heads = node.in.map((l) => g.links[l].signalHead);
    expect(new Set(heads)).toEqual(new Set(arms.map((a) => `j|${a.id}`)));
  });
});
