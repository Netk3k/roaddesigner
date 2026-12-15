/**
 * Traffic settles instead of locking up: drivers follow the time roads
 * actually take (queues included), and fewer people set off into a jam.
 */
import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { buildRoadGraph } from '../src/sim/network/build';
import { TrafficEngine } from '../src/sim/engine/engine';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0]): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, ''), curved: false }, structures: [],
});
const junction = (id: string, x: number, y: number): Junction => ({
  id, name: '', position: ll(x, y), control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
  islandRadius: 9, markings: true, osmArms: [], excludedArms: [],
});
const doc = (roads: Road[], junctions: Junction[] = []): DesignDocument => ({ roads, junctions, osmEdits: [] });
const BOUNDS = [...ll(-2000, -2000), ...ll(2000, 2000)] as [number, number, number, number];
const build = (d: DesignDocument) => buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: d });

/** A busy A road with a B road joining at a give-way: far more traffic than the side road can get out. */
const busyT = () => build(doc(
  [road('main', [[-1500, 0], [1500, 0]], 'a-primary'), road('side', [[0, -1500], [0, 0]], 'b-road')],
  [junction('j', 0, 0)],
));

describe('traffic demand and route choice', () => {
  it('routes follow the time links take now; blue-light routing keeps normal speeds', () => {
    // A square block: two ways from the bottom-left corner to the top-right.
    const g = build(doc(
      [
        road('s', [[-400, -400], [400, -400]], 'b-road'), road('e', [[400, -400], [400, 400]], 'b-road'),
        road('w', [[-400, -400], [-400, 400]], 'b-road'), road('n', [[-400, 400], [400, 400]], 'b-road'),
        road('in', [[-1200, -400], [-400, -400]], 'b-road'), road('out', [[400, 400], [1200, 400]], 'b-road'),
      ],
      [junction('sw', -400, -400), junction('se', 400, -400), junction('nw', -400, 400), junction('ne', 400, 400)],
    ));
    const e = new TrafficEngine(g, { seed: 1, density: 0 });
    const r = e.router;
    const near = (x: number, y: number) => (l: (typeof g.links)[number]) => Math.hypot(l.line[0][0] - x, l.line[0][1] - y) < 40;
    const from = g.links.find((l) => near(-1200, -400)(l) && l.line[l.line.length - 1][0] > -500)!;
    const to = g.links.find((l) => near(400, 400)(l) && l.line[l.line.length - 1][0] > 1100)!;
    const first = r.route(from.id, to.id)!;
    expect(first).not.toBeNull();
    const firstMid = first[1];
    // Make the first way's middle link very slow (a queue): the route goes the other way.
    const times = Float64Array.from(r.freeTime);
    times[firstMid] += 300;
    r.setTimes(times);
    expect(r.version).toBe(1);
    const second = r.route(from.id, to.id)!;
    expect(second).not.toContain(firstMid);
    expect(r.routeTime(second)).toBeLessThan(r.routeTime(first));
    expect(r.routeTime(first) - r.routeTime(first, 0, false)).toBeCloseTo(300, 6);
    // Blue lights get through: emergency routing still takes the shorter way.
    expect(r.routeAny(from.id, to.id)).toEqual(first);
  });

  it('an overloaded give-way settles: the queue stops growing and some trips are put off', () => {
    const g = busyT();
    const fixed = new TrafficEngine(g, { seed: 3, density: 3, respondToDelay: false });
    const elastic = new TrafficEngine(g, { seed: 3, density: 3 });
    for (const e of [fixed, elastic]) e.populate();
    const side = g.links.find((l) => l.yields && Math.hypot(...l.line[l.line.length - 1]) < 30)!;
    const onSide = (e: TrafficEngine) => e.vehicles.filter((v) => !v.onPath && v.link === side.id).length;
    const at: Record<string, number[]> = { fixed: [], elastic: [] };
    for (let m = 1; m <= 20; m++) {
      for (let k = 0; k < 600; k++) { fixed.step(); elastic.step(); }
      if (m % 5 === 0) { at.fixed.push(onSide(fixed)); at.elastic.push(onSide(elastic)); }
    }
    // The side road's measured time shows the queue.
    expect(elastic.linkTimes()[side.id]).toBeGreaterThan(elastic.router.freeTime[side.id] + 15);
    expect(elastic.counters.deterred).toBeGreaterThan(0);
    expect(fixed.counters.deterred).toBe(0);
    // With a set flow the side road's queue grows and grows; with people responding to delay it holds steady.
    expect(at.fixed[3]).toBeGreaterThan(at.fixed[0] + 40);
    expect(Math.max(...at.elastic)).toBeLessThan(30);
    // Traffic still flows through it.
    expect(elastic.counters.arrived).toBeGreaterThan(fixed.counters.arrived * 0.7);
  }, 60000);
});
