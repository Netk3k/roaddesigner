import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { MARKING_SPEC, markingZones, roadMarkings, type MarkingLine } from '../src/core/network/laneMarkings';
import { roadGeometry } from '../src/core/network/roadGeometry';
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
const doc = (roads: Road[], junctions: Junction[] = []): DesignDocument => ({ roads, junctions, osmEdits: [] });

/** Markings of a road in the test's frame (x east, y north, metres from O). */
function marks(r: Road, d: DesignDocument = doc([r])) {
  const g = roadGeometry(r);
  const lines = roadMarkings(r, designTapers(d).get(r.id), markingZones(d).get(r.id));
  return lines.map((m) => ({ ...m, pts: m.xy.map((p) => proj.toLocal(g.proj.toLngLat(p))) }));
}
type M = MarkingLine & { pts: [number, number][] };
const ys = (ms: M[]) => [...new Set(ms.map((m) => Math.round(m.pts[0][1] * 100) / 100))].sort((a, b) => a - b);
const len = (m: M) => m.pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - m.pts[i][0], p[1] - m.pts[i][1]), 0);
const of = (ms: M[], kind: string) => ms.filter((m) => m.kind === kind);

describe('lane markings', () => {
  it('a single-carriageway A road: solid edge lines and a dashed centre line', () => {
    const r = road('a', [[-500, 0], [500, 0]], 'a-road');
    const ms = marks(r);
    const edges = of(ms, 'edge'), centre = of(ms, 'centre');
    expect(of(ms, 'lane')).toHaveLength(0);
    // Edges just inside the running lanes (2 × 3.65 m), the full length.
    expect(edges).toHaveLength(2);
    const w = MARKING_SPEC.edge.fast.width;
    const [lo, hi] = ys(edges);
    expect(lo).toBeCloseTo(-(3.65 - w / 2), 1);
    expect(hi).toBeCloseTo(3.65 - w / 2, 1);
    for (const e of edges) expect(len(e)).toBeCloseTo(1000, 0);
    // Centre line on the crown, 4 m marks every 9 m (60 mph).
    expect(ys(centre)).toEqual([0]);
    const c = MARKING_SPEC.centre.fast;
    expect(centre.length).toBe(Math.ceil(1000 / (c.mark + c.gap)));
    expect(len(centre[0])).toBeCloseTo(c.mark, 5);
  });

  it('a dual three-lane motorway: hard shoulders, lane lines, no centre line', () => {
    const r = road('m', [[-500, 0], [500, 0]], 'motorway', { dual: true });
    const ms = marks(r);
    expect(of(ms, 'centre')).toHaveLength(0);
    const edges = of(ms, 'edge');
    expect(edges).toHaveLength(4);
    for (const e of edges) expect(e.width).toBe(MARKING_SPEC.edge.motorway.width);
    // Left carriageway (traffic keeps left): hard shoulder outside, lanes of 3.65 m, reserve of 3 m in the middle.
    const left = ys(edges).filter((y) => y > 0);
    expect(left[0]).toBeCloseTo(1.5 + 0.7 + 0.1, 1); // by the reserve
    expect(left[1] - left[0]).toBeCloseTo(3 * 3.65 - 0.2, 1);
    const lane = of(ms, 'lane');
    expect(ys(lane).filter((y) => y > 0)).toHaveLength(2);
    expect(ys(lane).filter((y) => y < 0)).toHaveLength(2);
    expect(len(lane[0])).toBeCloseTo(MARKING_SPEC.lane.fast.mark, 5);
  });

  it('slower roads use shorter, narrower lines; minor roads only a centre line; service roads none', () => {
    const b = road('b', [[0, 0], [300, 0]], 'b-road', { speedLimit: 30 });
    const c = of(marks(b), 'centre');
    expect(c[0].width).toBe(MARKING_SPEC.centre.slow.width);
    const country = marks(road('c', [[0, 0], [300, 0]], 'country'));
    expect(of(country, 'edge')).toHaveLength(0);
    expect(of(country, 'centre').length).toBeGreaterThan(10);
    const narrow = marks(road('n', [[0, 0], [300, 0]], 'country', { laneWidth: 2.2, width: 4.4 }));
    expect(narrow).toHaveLength(0);
    expect(marks(road('s', [[0, 0], [300, 0]], 'service'))).toHaveLength(0);
  });

  it('a one-way slip road: edges, no centre line', () => {
    const ms = marks(road('s', [[0, 0], [300, 0]], 'slip'));
    expect(of(ms, 'edge')).toHaveLength(2);
    expect(of(ms, 'centre')).toHaveLength(0);
  });

  it('a T-junction: the side road stops at its give-way line; the main road edge is broken across the mouth only', () => {
    const main = road('main', [[-300, 0], [300, 0]], 'a-road');
    const side = road('side', [[0, 0], [0, 300]], 'b-road'); // joins from the north (the left of the main road)
    const d = doc([main, side], [junction('t', 0, 0)]);
    const sm = marks(side, d);
    for (const m of sm) for (const p of m.pts) expect(p[1]).toBeGreaterThan(3.65);
    // The side road's centre line turns into a warning line on the approach.
    const warn = of(sm, 'warning');
    expect(warn.length).toBeGreaterThan(2);
    for (const m of warn) expect(m.pts[0][1]).toBeLessThan(60);
    const mm = marks(main, d);
    const solidNorth = of(mm, 'edge').filter((m) => m.pts[0][1] > 0);
    const solidSouth = of(mm, 'edge').filter((m) => m.pts[0][1] < 0);
    expect(solidSouth).toHaveLength(1); // unbroken
    expect(solidNorth).toHaveLength(2); // either side of the mouth
    const mouth = of(mm, 'mouth');
    expect(mouth.length).toBeGreaterThan(3);
    for (const m of mouth) { expect(m.pts[0][1]).toBeGreaterThan(0); expect(Math.abs(m.pts[0][0])).toBeLessThan(15); }
    // The main road's centre line carries on through as a warning line.
    expect(of(mm, 'warning').some((m) => Math.abs(m.pts[0][0]) < 5)).toBe(true);
  });

  it('a roundabout: no markings inside the ring', () => {
    const ew = road('ew', [[-300, 0], [300, 0]], 'a-road');
    const ns = road('ns', [[0, -300], [0, 300]], 'b-road');
    const d = doc([ew, ns], [junction('r', 0, 0, { control: 'roundabout', roundaboutRadius: 22, islandRadius: 12 })]);
    for (const r of [ew, ns]) {
      const ms = marks(r, d);
      expect(ms.length).toBeGreaterThan(10);
      for (const m of ms) for (const p of m.pts) expect(Math.hypot(p[0], p[1])).toBeGreaterThan(22);
    }
  });

  it('markings sit on bridges and are left out in tunnels', () => {
    const r: Road = { ...road('a', [[0, 0], [400, 0]], 'a-road'), structures: [{ id: 'b', kind: 'bridge', from: 100, to: 150 }, { id: 't', kind: 'tunnel', from: 250, to: 330 }] };
    const ms = marks(r);
    const onBridge = ms.filter((m) => m.structure === 'bridge');
    expect(onBridge.length).toBeGreaterThan(2);
    for (const m of onBridge) for (const p of m.pts) expect(p[0]).toBeGreaterThan(99.9), expect(p[0]).toBeLessThan(150.1);
    for (const m of ms) for (const p of m.pts) expect(p[0] > 250.1 && p[0] < 329.9).toBe(false);
  });

  it('a dual carriageway tapering into a single road: lane lines end, edge lines converge', () => {
    const dual = road('d', [[-400, 0], [0, 0]], 'a-primary', { dual: true });
    const single = road('s', [[0, 0], [300, 0]], 'a-road');
    const d = doc([dual, single]);
    expect(designTapers(d).get('d')?.end).toBeTruthy();
    const ms = marks(dual, d);
    const lane = of(ms, 'lane');
    expect(lane.length).toBeGreaterThan(10);
    for (const m of lane) expect(m.pts[0][0]).toBeLessThan(-20);
    // At the joint the outer edges are within the single road.
    const endY = of(ms, 'edge').map((m) => m.pts[m.pts.length - 1]).filter((p) => p[0] > -1 || p[0] < -399).map((p) => Math.abs(p[1]));
    expect(Math.max(...endY)).toBeLessThan(9);
  });
});
