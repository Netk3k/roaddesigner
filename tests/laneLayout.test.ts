import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, LaneChange, LngLat, Road } from '../src/core/types';
import { baseLanes, canChangeLanes, laneLayout, ownCarriageways } from '../src/core/network/laneLayout';
import { markingZones, roadMarkings } from '../src/core/network/laneMarkings';
import { roadBands } from '../src/core/network/roadBands';
import { roadGeometry } from '../src/core/network/roadGeometry';
import { removeRoadIntervals, reverseRoad } from '../src/core/network/roadOps';
import { parseProject, serializeProject } from '../src/core/project/projectFile';
import { buildRoadGraph } from '../src/sim/network/build';
import { designTapers } from '../src/map/networkData';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0], patch: Partial<Road['properties']> = {}, laneChanges?: LaneChange[]): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, '', patch.dual), curved: false, ...patch }, structures: [],
  ...(laneChanges ? { laneChanges } : {}),
});
const doc = (roads: Road[]): DesignDocument => ({ roads, junctions: [], osmEdits: [] });
const change = (c: Partial<LaneChange>): LaneChange => ({ id: 'c', at: 400, dir: 'forward', delta: 1, side: 'offside', taper: 100, ...c });

/** Markings of a road in the test's frame (x east, y north, metres from O). */
function marks(r: Road, d: DesignDocument = doc([r])) {
  const g = roadGeometry(r);
  return roadMarkings(r, designTapers(d).get(r.id), markingZones(d).get(r.id))
    .map((m) => ({ ...m, pts: m.xy.map((p) => proj.toLocal(g.proj.toLngLat(p))) }));
}

describe('lane layout', () => {
  it('splits a road’s lanes between its directions', () => {
    expect(baseLanes({ lanes: 6, dual: true, oneway: false })).toEqual({ fwd: 3, back: 3 });
    expect(baseLanes({ lanes: 3, dual: false, oneway: false })).toEqual({ fwd: 1, back: 2 });
    expect(baseLanes({ lanes: 2, dual: false, oneway: true })).toEqual({ fwd: 2, back: 0 });
    expect(baseLanes({ lanes: 1, dual: false, oneway: false })).toEqual({ fwd: 0.5, back: 0.5 });
    expect(canChangeLanes({ ...createRoadProperties('country', 'x', ''), lanes: 1 })).toBe(false);
    expect(canChangeLanes(createRoadProperties('b-road', 'x', ''))).toBe(true);
  });

  it('a lane gained by the drawing-direction traffic: three lanes become four over the taper', () => {
    const r = road('m', [[0, 0], [1000, 0]], 'motorway', { dual: true }, [change({})]);
    const l = laneLayout(r);
    expect(l.fwd.at(399)).toBe(3);
    expect(l.fwd.at(450)).toBeCloseTo(3.5, 5);
    expect(l.fwd.at(501)).toBe(4);
    expect(l.fwd.whole(449)).toBe(3);
    expect(l.fwd.whole(451)).toBe(4);
    expect(l.back!.at(800)).toBe(3); // the other carriageway is untouched
    // The carriageway widens outwards by one lane; its inner edge by the reserve stays put.
    const [a0] = ownCarriageways(r, 0), [a1] = ownCarriageways(r, 900);
    expect(a1.width - a0.width).toBeCloseTo(3.65, 5);
    expect(a1.offset - a1.width / 2).toBeCloseTo(a0.offset - a0.width / 2, 5);
  });

  it('a backward change sits before `at` as seen from the drawn start, and is met first by its traffic', () => {
    const r = road('a', [[0, 0], [600, 0]], 'a-primary', { dual: true }, [change({ dir: 'backward', delta: -1, at: 300, taper: 60 })]);
    const z = laneLayout(r).back!.zones[0];
    expect([z.from, z.to, z.n0, z.n1]).toEqual([240, 300, 2, 1]);
    expect(laneLayout(r).back!.at(400)).toBe(2); // where that traffic starts (the far end)
    expect(laneLayout(r).back!.at(100)).toBe(1);
  });

  it('never drops the last lane, nor goes past the most lanes', () => {
    const r = road('s', [[0, 0], [600, 0]], 'slip', {}, [change({ delta: -1, at: 100 }), change({ id: 'd', delta: -1, at: 300 })]);
    const l = laneLayout(r);
    expect(l.fwd.base).toBe(1);
    expect(l.fwd.zones).toHaveLength(0);
  });

  it('a three-lane carriageway tapering into a two-lane one ends its nearside lane along the taper', () => {
    const m = road('m', [[-800, 0], [0, 0]], 'motorway', { dual: true });
    const a = road('a', [[0, 0], [600, 0]], 'a-primary', { dual: true });
    const tapers = designTapers(doc([m, a])).get('m');
    expect(tapers?.end).toBeDefined();
    const l = laneLayout(m, tapers);
    expect(l.fwd.zones).toHaveLength(1);
    expect(l.fwd.zones[0].change.side).toBe('nearside');
    expect(l.fwd.at(-1 + roadGeometry(m).length)).toBeCloseTo(2, 1);
    // Traffic the other way joins from two lanes and gains its third over the taper.
    expect(l.back!.base).toBe(2);
    expect(l.back!.at(0)).toBe(3);
    // The taper is long enough to be gentle at motorway speeds.
    expect(tapers!.end!.length).toBeGreaterThanOrEqual(110);
  });
});

describe('lane changes drawn', () => {
  it('a dropped lane: a broken lane-drop line along the taper, one lane line fewer after it', () => {
    const r = road('m', [[0, 0], [1000, 0]], 'motorway', { dual: true }, [change({ delta: -1, side: 'nearside', at: 500, taper: 150 })]);
    const ms = marks(r);
    const drops = ms.filter((m) => m.kind === 'laneDrop');
    expect(drops.length).toBeGreaterThan(5);
    // All on the left (drawing-direction) carriageway, before or over the taper.
    for (const m of drops) {
      expect(m.pts[0][1]).toBeGreaterThan(0);
      expect(m.pts[0][0]).toBeLessThan(651);
    }
    const laneLinesAt = (x: number) => new Set(ms.filter((m) => m.kind === 'lane' && m.pts[0][1] > 0 && m.pts.some((p) => Math.abs(p[0] - x) < 6)).map((m) => Math.round(m.pts[0][1]))).size;
    expect(laneLinesAt(200)).toBe(2); // three lanes, well before the drop
    expect(laneLinesAt(450)).toBe(1); // the lane that ends is marked off by the lane-drop line
    expect(laneLinesAt(900)).toBe(1); // two lanes: one line
    // The carriageway's outer edge line comes in by a lane.
    const edgeY = (x: number) => Math.max(...ms.filter((m) => m.kind === 'edge').flatMap((m) => m.pts.filter((p) => Math.abs(p[0] - x) < 3).map((p) => p[1])));
    expect(edgeY(200) - edgeY(900)).toBeCloseTo(3.65, 1);
  });

  it('a lane gained: the hard shoulder moves out with the carriageway', () => {
    const r = road('m', [[0, 0], [600, 0]], 'motorway', { dual: true }, [change({ at: 200, taper: 60, side: 'nearside' })]);
    const g = roadGeometry(r);
    const out = roadBands(r, undefined, markingZones(doc([r])).get('m'));
    const north = out.bands.filter((b) => b.kind === 'shoulder').map((b) => b.ring.map((p) => proj.toLocal(g.proj.toLngLat(p)))).find((pts) => pts.every((p) => p[1] > 0))!;
    const outerAt = (x: number) => Math.max(...north.filter((p) => Math.abs(p[0] - x) < 8).map((p) => p[1]));
    expect(outerAt(500) - outerAt(100)).toBeCloseTo(3.65, 1);
  });
});

describe('lane changes kept and carried', () => {
  const r = road('m', [[0, 0], [1000, 0]], 'motorway', { dual: true }, [change({ id: 'g' }), change({ id: 'h', dir: 'backward', at: 800, delta: -1, side: 'nearside', taper: 120 })]);

  it('round-trips through the project file, and drops nonsense', () => {
    const project = { id: 'p', name: 'x', createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', view: { center: O, zoom: 15, bearing: 0, pitch: 0 }, basemap: 'streets' as const, document: doc([r]) };
    const back = parseProject(JSON.parse(JSON.stringify(serializeProject(project))));
    expect(back.document.roads[0].laneChanges).toEqual(r.laneChanges);
    const bad = JSON.parse(JSON.stringify(serializeProject(project)));
    bad.roads.features[0].properties.laneChanges.push({ id: 'z', at: 'x', dir: 'up', delta: 3 });
    expect(parseProject(bad).document.roads[0].laneChanges).toHaveLength(2);
  });

  it('a reversed road keeps its lanes where they were', () => {
    const rev = reverseRoad(r);
    const before = laneLayout(r), after = laneLayout(rev);
    for (const s of [100, 420, 470, 700, 900]) {
      expect(after.back!.at(1000 - s)).toBeCloseTo(before.fwd.at(s), 5);
      expect(after.fwd.at(1000 - s)).toBeCloseTo(before.back!.at(s), 5);
    }
  });

  it('a road cut in two keeps the changes that lie wholly within each piece', () => {
    const pieces = removeRoadIntervals(r, [[600, 650]]);
    expect(pieces).toHaveLength(2);
    expect(pieces[0].laneChanges?.map((c) => c.id)).toEqual(['g']);
    expect(pieces[1].laneChanges?.map((c) => [c.id, Math.round(c.at)])).toEqual([['h', 150]]);
  });

  it('the simulation gives each stretch its own lane count', () => {
    const BOUNDS: [number, number, number, number] = [...ll(-1000, -1000), ...ll(2000, 1000)] as [number, number, number, number];
    const g = buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: doc([r]) });
    const eastbound = g.links.filter((l) => l.spec.refId === 'm' && l.line[l.line.length - 1][0] > l.line[0][0]);
    const westbound = g.links.filter((l) => l.spec.refId === 'm' && l.line[l.line.length - 1][0] < l.line[0][0]);
    const lanesAt = (ls: typeof eastbound, x: number) => ls.find((l) => Math.min(l.line[0][0], l.line[l.line.length - 1][0]) <= x && Math.max(l.line[0][0], l.line[l.line.length - 1][0]) >= x)!.lanes;
    expect(lanesAt(eastbound, 200)).toBe(3);
    expect(lanesAt(eastbound, 800)).toBe(4);
    expect(lanesAt(westbound, 900)).toBe(3);
    expect(lanesAt(westbound, 300)).toBe(2);
    // Every eastbound lane carries on through the gain (no dead ends).
    const first = eastbound.find((l) => l.lanes === 3)!;
    expect(first.paths.length).toBeGreaterThan(0);
    const lanesThrough = first.paths.map((p) => g.paths[p]).filter((p) => g.links[p.to].lanes === 4);
    expect(lanesThrough.length).toBeGreaterThan(0);
  });
});
