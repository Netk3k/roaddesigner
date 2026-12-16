import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { roadsInBox } from '../src/core/network/junctionGeometry';
import { markingZones } from '../src/core/network/laneMarkings';
import { buildRoadGraph } from '../src/sim/network/build';
import { designTapers } from '../src/map/networkData';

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

/** An n × n grid of roads 300 m apart (drawn a block at a time) crossing at mixed junctions, a motorway and slip roads. */
function bigDesign(n: number): DesignDocument {
  const roads: Road[] = [], junctions: Junction[] = [];
  const S = 300, E = (n - 1) * S;
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < n - 1; k++) roads.push(road(`h${i}_${k}`, [[k * S, i * S], [(k + 1) * S, i * S]], i % 3 === 0 ? 'a-primary' : 'a-road', i % 3 === 0 ? { dual: true } : {}));
    for (let k = 0; k < n - 1; k++) roads.push(road(`v${i}_${k}`, [[i * S, k * S], [i * S, (k + 1) * S]], 'b-road'));
  }
  for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) {
    const c = (i + k) % 4;
    junctions.push(junction(`j${i}_${k}`, k * S, i * S, c === 0 ? { control: 'signals' } : c === 1 ? { control: 'roundabout' } : c === 2 ? { ghostIsland: true } : {}));
  }
  roads.push(road('m', [[-200, -400], [E + 200, -400]], 'motorway', { dual: true }));
  for (let k = 0; k < n - 1; k++) roads.push(road(`on${k}`, [[k * S + 20, -300], [k * S + 150, -380], [k * S + 280, -392]], 'slip'));
  return { roads, junctions, osmEdits: [] };
}

describe('large designs', () => {
  it('finding the roads near a place uses a grid index on big designs, with exactly the same answer', () => {
    const d = bigDesign(12);
    const plain = (box: [number, number, number, number], m: number) => roadsInBox(box, d.roads.slice(), m);
    let k = 0;
    for (let x = -500; x <= 3800; x += 173) for (let y = -600; y <= 3800; y += 211) {
      const [a, b] = ll(x, y), [c, e] = ll(x + (k % 3) * 40, y + (k % 5) * 30);
      const box: [number, number, number, number] = [a, b, c, e];
      const m = [5, 20, 60][k++ % 3];
      // (The design's own list is indexed after its first search.)
      expect(roadsInBox(box, d.roads, m)).toEqual(plain(box, m));
    }
    expect(k).toBeGreaterThan(300);
  });

  it('a 600-road design stays quick to edit and to rebuild the traffic network for', () => {
    const d = bigDesign(18);
    expect(d.roads.length).toBeGreaterThan(600);
    designTapers(d); markingZones(d);
    const r = d.roads[40];
    const edited = { ...d, roads: d.roads.map((x) => (x === r ? { ...x, properties: { ...x.properties, lanes: 4 } } : x)) };
    let t = performance.now();
    designTapers(edited); markingZones(edited);
    const edit = performance.now() - t;
    t = performance.now();
    const g = buildRoadGraph({ origin: O, bounds: [...ll(-1000, -1000), ...ll(6000, 6000)] as [number, number, number, number], osmRoads: [], doc: edited });
    const build = performance.now() - t;
    expect(g.links.length).toBeGreaterThan(1500);
    // About 40 ms and 105 ms here: generous limits, to catch anything that grows with roads × roads again.
    expect(edit).toBeLessThan(300);
    expect(build).toBeLessThan(1500);
  });
});
