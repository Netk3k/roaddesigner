import { describe, expect, it } from 'vitest';
import { add, perp, pointAt, scale } from '../src/core/geometry/polyline';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { TrafficEngine, type Vehicle } from '../src/sim/engine/engine';
import { buildRoadGraph, laneOffset } from '../src/sim/network/build';

/**
 * Guards for the engine's speed-ups: the bookkeeping they rely on stays exact,
 * and the fast pose gives the same numbers as the plain geometry.
 */
const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0], dual = false): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, '', dual), curved: true }, structures: [],
});
const junction = (id: string, x: number, y: number, patch: Partial<Junction> = {}): Junction => ({
  id, name: '', position: ll(x, y), control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
  islandRadius: 9, markings: true, osmArms: [], excludedArms: [], ...patch,
});
const doc: DesignDocument = {
  roads: [
    road('dual', [[-800, 0], [-300, 40], [300, -40], [800, 0]], 'a-road', true),
    road('ns', [[0, -600], [0, 600]], 'b-road'),
    road('bend', [[-500, -500], [-200, -300], [200, -350], [500, -500]], 'country'),
  ],
  junctions: [junction('s', 0, 0, { control: 'signals' })],
  osmEdits: [],
};
const BOUNDS = [...ll(-1000, -1000), ...ll(1000, 1000)] as [number, number, number, number];

/** The pose as the engine first computed it (pointAt, perp, scale, add). */
function reference(e: TrafficEngine, v: Vehicle): [number, number, number] {
  const g = e.graph;
  if (v.onPath) {
    const P = g.paths[v.path];
    const { point, dir } = pointAt(P.line, v.s, P.cum);
    const q = v.out ? add(point, scale(perp(dir), v.shift)) : point;
    return [q[0], q[1], Math.atan2(dir[1], dir[0])];
  }
  const L = g.links[v.link];
  const { point, dir } = pointAt(L.line, v.s, L.cum);
  const shift = v.held ? v.nudge : v.shift; // (no event zones in this test)
  const q = add(point, scale(perp(dir), laneOffset(L, v.lane) + v.lat + shift));
  return [q[0], q[1], Math.atan2(dir[1], dir[0]) + (v.held ? v.skew : 0)];
}

describe('engine speed-ups', () => {
  it('lane-change bookkeeping stays exact and the fast pose matches the geometry, bit for bit', () => {
    const g = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc });
    const e = new TrafficEngine(g, { seed: 4, density: 2, respondToDelay: false });
    e.populate();
    let checked = 0, wrongPose = 0;
    for (let k = 0; k < 2500; k++) {
      e.step();
      if (k % 25) continue;
      expect(e.checkWanting()).toBe(true);
      for (const v of e.vehicles) {
        const p = e.poseInto(v), r = reference(e, v);
        if (p[0] !== r[0] || p[1] !== r[1] || p[2] !== r[2]) wrongPose++;
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5000);
    expect(wrongPose).toBe(0);
    expect(e.counters.arrived).toBeGreaterThan(50);
  });
});
