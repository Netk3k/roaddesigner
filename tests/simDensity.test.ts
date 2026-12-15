import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { buildRoadGraph } from '../src/sim/network/build';
import type { RoadGraph } from '../src/sim/network/types';
import { TrafficEngine } from '../src/sim/engine/engine';
import { congestionLevel, DensityTracker } from '../src/sim/engine/density';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0]): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, ''), curved: false }, structures: [],
});
const junction = (id: string, x: number, y: number, patch: Partial<Junction> = {}): Junction => ({
  id, name: '', position: ll(x, y), control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
  islandRadius: 9, markings: true, osmArms: [], excludedArms: [], ...patch,
});
const doc = (roads: Road[], junctions: Junction[] = []): DesignDocument => ({ roads, junctions, osmEdits: [] });
const BOUNDS = [...ll(-2000, -2000), ...ll(2000, 2000)] as [number, number, number, number];
const build = (d: DesignDocument) => buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: d });

function simulate(e: TrafficEngine, t: DensityTracker, seconds: number) {
  for (let k = 0; k < seconds * 10; k++) { e.step(); t.update(e, 0.1); }
}
/** Links leading into the junction at the origin, and links leaving it. */
const approaches = (g: RoadGraph) => g.links.filter((l) => Math.hypot(...l.line[l.line.length - 1]) < 30 && l.length > 100);
const exits = (g: RoadGraph) => g.links.filter((l) => Math.hypot(...l.line[0]) < 30 && l.length > 100);

describe('traffic density levels', () => {
  it('maps speed, occupancy and queues to the five colours', () => {
    expect(congestionLevel(0.95, 0.05, 0)).toBe(0);
    expect(congestionLevel(0.65, 0.1, 0)).toBe(1);
    expect(congestionLevel(0.45, 0.1, 0)).toBe(2);
    expect(congestionLevel(0.2, 0.3, 0.2)).toBe(3);
    expect(congestionLevel(0.05, 0.9, 0.9)).toBe(4);
    // A packed road is congested even if the few speed readings look fine…
    expect(congestionLevel(0.9, 0.7, 0)).toBe(3);
    // …but only stopped traffic is "stationary".
    expect(congestionLevel(0.9, 0.95, 0)).toBeLessThan(4);
  });

  it('a quiet road is green in both directions', () => {
    const g = build(doc([road('a', [[-800, 0], [800, 0]], 'a-road')]));
    const e = new TrafficEngine(g, { seed: 3, density: 1 });
    e.populate();
    const t = new DensityTracker(g);
    simulate(e, t, 200);
    expect([...t.levels]).toEqual(g.links.map(() => 0));
  });

  it('an overloaded signal junction: queues on the approaches go red / dark red, roads away stay clear', () => {
    const g = build(doc([road('a', [[-800, 0], [800, 0]], 'a-primary'), road('b', [[0, -800], [0, 800]], 'a-primary')],
      [junction('j', 0, 0, { control: 'signals' })]));
    const e = new TrafficEngine(g, { seed: 3, density: 3, respondToDelay: false });
    e.populate();
    const t = new DensityTracker(g);
    simulate(e, t, 300);
    expect(approaches(g)).toHaveLength(4);
    for (const l of approaches(g)) expect(t.levels[l.id]).toBeGreaterThanOrEqual(3);
    for (const l of exits(g)) expect(t.levels[l.id]).toBeLessThanOrEqual(1);

    // When the traffic dies away (and the queues have cleared) the colours recover.
    e.setDensity(0);
    for (let k = 0; k < 300 && e.vehicles.length; k++) simulate(e, t, 10);
    expect(e.vehicles.length).toBe(0);
    simulate(e, t, 90);
    for (const l of g.links) expect(t.levels[l.id]).toBe(0);
  });

  it('at a busy priority junction the side road queues to give way', () => {
    const g = build(doc([road('main', [[-800, 0], [800, 0]], 'a-primary'), road('side', [[0, -800], [0, 0]], 'b-road')], [junction('j', 0, 0)]));
    const e = new TrafficEngine(g, { seed: 3, density: 3, respondToDelay: false });
    e.populate();
    const t = new DensityTracker(g);
    simulate(e, t, 300);
    const side = approaches(g).find((l) => l.yields)!;
    expect(t.levels[side.id]).toBeGreaterThanOrEqual(2);
  });
});
