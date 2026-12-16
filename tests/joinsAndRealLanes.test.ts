import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { markingZones } from '../src/core/network/laneMarkings';
import { buildJunctionShapes } from '../src/core/network/junctionGeometry';
import { reverseRoad, removeRoadIntervals } from '../src/core/network/roadOps';
import { parseProject, serializeProject } from '../src/core/project/projectFile';
import { roadGeometry } from '../src/core/network/roadGeometry';
import { carriageways } from '../src/map/networkData';
import { osmMarkingPositions } from '../src/map/layers/osmMarkings';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0], patch: Partial<Road['properties']> = {}): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, '', patch.dual), curved: false, ...patch }, structures: [],
});
const doc = (roads: Road[], junctions: Junction[] = []): DesignDocument => ({ roads, junctions, osmEdits: [] });

describe('a road joining another is drawn beneath it', () => {
  it('a slip road merging into a designed carriageway: its end, from where it reaches the other road, goes under', () => {
    const main = road('m', [[-500, 0], [500, 0]], 'link', { width: 10 }); // one-way, 10 m
    const slip = road('s', [[-200, 40], [-60, 12], [0, 0]], 'slip');
    const z = markingZones(doc([main, slip])).get('s')!;
    expect(z.under).toHaveLength(1);
    const [u0, u1] = z.under[0];
    expect(u1).toBeCloseTo(roadGeometry(slip).length, 3); // up to its end
    expect(u1 - u0).toBeGreaterThan(5);
    // Drawn in two parts: the end beneath, the rest as usual.
    const lines = carriageways(slip, undefined, z.under);
    expect(lines.filter((l) => l.under)).toHaveLength(1);
    expect(lines.filter((l) => !l.under).length).toBeGreaterThan(0);
    // The road it joins is not drawn beneath anything.
    expect(markingZones(doc([main, slip])).get('m')?.under ?? []).toHaveLength(0);
  });

  it('a road ending on a real road: the same, from the real road’s line kept with it', () => {
    const slip: Road = {
      ...road('s', [[-200, 40], [-60, 12], [0, 0]], 'slip'),
      joins: { end: { osmId: 7, line: [ll(-400, 0), ll(400, 0)], halfWidth: 7 } },
    };
    const z = markingZones(doc([slip])).get('s')!;
    expect(z.under).toHaveLength(1);
    expect(z.stop).toHaveLength(1);
    // Kept through a save, reversed with the road, dropped from a piece that loses that end.
    const project = { id: 'p', name: 'x', createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', view: { center: O, zoom: 15, bearing: 0, pitch: 0 }, document: doc([slip]) };
    expect(parseProject(JSON.parse(JSON.stringify(serializeProject(project)))).document.roads[0].joins).toEqual(slip.joins);
    expect(reverseRoad(slip).joins).toEqual({ start: slip.joins!.end });
    const [first, second] = removeRoadIntervals(slip, [[50, 60]]);
    expect(first.joins).toBeUndefined();
    expect(second.joins?.end?.osmId).toBe(7);
  });

  it('a road that only passes near another is not drawn beneath it', () => {
    const main = road('m', [[-500, 0], [500, 0]], 'a-road');
    const side = road('s', [[0, 100], [0, 30]], 'b-road');
    expect(markingZones(doc([main, side])).get('s')?.under ?? []).toHaveLength(0);
  });
});

describe('real-road lanes from the map data', () => {
  it('a motorway carriageway: three lanes between a hard shoulder and an offside strip', () => {
    const m = osmMarkingPositions('motorway', 'one');
    // 14.25 m: 2.6 m hard shoulder (nearside, left of the traffic), 3 × 3.65 m, 0.7 m strip.
    expect(m.edgeL).toBeCloseTo(-7.125 + 2.6 + 0.1, 5);
    expect(m.edgeR).toBeCloseTo(7.125 - 0.7 - 0.1, 5);
    expect(m.lane1).toBeCloseTo(-7.125 + 2.6 + 3.65, 5);
    expect(m.lane2).toBeCloseTo(-7.125 + 2.6 + 7.3, 5);
    expect(m.centre).toBeUndefined();
  });

  it('a dual A road carriageway has two lanes; single roads a centre line; minor roads nothing', () => {
    const t = osmMarkingPositions('trunk', 'one');
    expect(t.lane1).toBeDefined();
    expect(t.lane2).toBeUndefined();
    const p = osmMarkingPositions('primary', 'two');
    expect(p.centre).toBe(0);
    expect(p.edgeL).toBeCloseTo(-(p.edgeR as number), 5);
    expect(osmMarkingPositions('primary', 'ramp').lane1).toBeUndefined();
    expect(osmMarkingPositions('minor', 'two')).toEqual({});
  });
});

describe('roundabout ring class and open middle', () => {
  const j: Junction = {
    id: 'j', name: '', position: O, control: 'roundabout', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 25,
    islandRadius: 16, markings: true, osmArms: [], excludedArms: [], overhead: true,
  };
  it('the ring takes the chosen class; with no arms and none chosen, a minor road', () => {
    expect(buildJunctionShapes(j, []).fills[0].roadClass).toBe('minor');
    expect(buildJunctionShapes({ ...j, ringClass: 'primary' }, []).fills[0].roadClass).toBe('primary');
  });
  it('a grass island by default; open, the ring has a hole and there is no island', () => {
    const grass = buildJunctionShapes(j, []);
    expect(grass.islands).toHaveLength(1);
    expect(grass.fills[0].hole).toBeUndefined();
    const open = buildJunctionShapes({ ...j, island: 'open' }, []);
    expect(open.islands).toHaveLength(0);
    expect(open.fills[0].hole?.length).toBeGreaterThan(10);
    expect(open.islandKerbs).toHaveLength(1);
  });
  it('both are kept in the project file', () => {
    const project = { id: 'p', name: 'x', createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', view: { center: O, zoom: 15, bearing: 0, pitch: 0 }, document: doc([], [{ ...j, ringClass: 'trunk', island: 'open' }]) };
    const back = parseProject(JSON.parse(JSON.stringify(serializeProject(project)))).document.junctions[0];
    expect(back.ringClass).toBe('trunk');
    expect(back.island).toBe('open');
  });
});
