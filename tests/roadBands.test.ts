import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { markingZones } from '../src/core/network/laneMarkings';
import { BAND_SPEC, roadBands, type RoadBand } from '../src/core/network/roadBands';
import { roadGeometry } from '../src/core/network/roadGeometry';
import { bandFeatures, designTapers } from '../src/map/networkData';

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

type B = RoadBand & { pts: [number, number][]; y0: number; y1: number; x0: number; x1: number };
/** Bands of a road in the test's frame (x east, y north, metres from O). */
function bands(r: Road, d: DesignDocument = doc([r])) {
  const g = roadGeometry(r);
  const out = roadBands(r, designTapers(d).get(r.id), markingZones(d).get(r.id));
  const local = (p: [number, number]) => proj.toLocal(g.proj.toLngLat(p));
  const bs: B[] = out.bands.map((b) => {
    const pts = b.ring.map(local);
    const xs = pts.map((p) => p[0]), yv = pts.map((p) => p[1]);
    return { ...b, pts, x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...yv), y1: Math.max(...yv) };
  });
  return { bands: bs, barriers: out.barriers.map((b) => ({ ...b, pts: b.xy.map(local) })) };
}
const of = (bs: B[], kind: string) => bs.filter((b) => b.kind === kind);

describe('carriageway bands', () => {
  it('a dual three-lane motorway: verge / hard shoulder / lanes / strip / reserve with barrier, both sides', () => {
    const r = road('m', [[-500, 0], [500, 0]], 'motorway', { dual: true });
    const { bands: bs, barriers } = bands(r);
    // 2 × 14.25 m carriageways about a 3 m reserve: outer edges at ±15.75 m.
    const verges = of(bs, 'verge');
    expect(verges).toHaveLength(2);
    const north = verges.find((v) => v.y0 > 0)!, south = verges.find((v) => v.y1 < 0)!;
    expect(north.y0).toBeCloseTo(15.75, 1);
    expect(north.y1).toBeCloseTo(15.75 + BAND_SPEC.verge.motorway, 1);
    expect(south.y1).toBeCloseTo(-15.75, 1);
    expect(north.surface).toBe('grass');
    // Hard shoulders on the nearside (3.3 m of strips: 2.6 m shoulder, 0.7 m strip by the reserve).
    const sh = of(bs, 'shoulder');
    expect(sh).toHaveLength(2);
    const shN = sh.find((b) => b.y0 > 0)!;
    expect(shN.y1).toBeCloseTo(15.75, 1);
    expect(shN.y1 - shN.y0).toBeCloseTo(2.6, 1);
    const strips = of(bs, 'strip');
    expect(strips).toHaveLength(2);
    const stN = strips.find((b) => b.y0 > 0)!;
    expect(stN.y0).toBeCloseTo(1.5, 1);
    expect(stN.y1 - stN.y0).toBeCloseTo(0.7, 1);
    // A 3 m grass reserve with a barrier down the middle, the whole length.
    const res = of(bs, 'reserve');
    expect(res).toHaveLength(1);
    expect(res[0].surface).toBe('grass');
    expect(res[0].y0).toBeCloseTo(-1.5, 1);
    expect(res[0].y1).toBeCloseTo(1.5, 1);
    expect(barriers).toHaveLength(1);
    expect(barriers[0].pts[0][1]).toBeCloseTo(0, 1);
    expect(res[0].x1 - res[0].x0).toBeCloseTo(1000, 0);
  });

  it('a single B road: narrow strips are not drawn, verges each side, no reserve', () => {
    const r = road('b', [[0, 0], [300, 0]], 'b-road'); // 2 × 3 m lanes + 0.5 m of strips
    const { bands: bs, barriers } = bands(r);
    expect(of(bs, 'strip')).toHaveLength(0);
    expect(of(bs, 'reserve')).toHaveLength(0);
    expect(barriers).toHaveLength(0);
    const v = of(bs, 'verge');
    expect(v).toHaveLength(2);
    expect(v.find((b) => b.y0 > 0)!.y0).toBeCloseTo(3.25, 1);
    expect(v.find((b) => b.y0 > 0)!.y1).toBeCloseTo(3.25 + BAND_SPEC.verge.secondary, 1);
    // An A road's 1 m of strips: 0.5 m each side, inside its edges.
    const a = of(bands(road('a', [[0, 0], [300, 0]], 'a-road')).bands, 'strip');
    expect(a).toHaveLength(2);
    expect(a.find((b) => b.y0 > 0)!.y1).toBeCloseTo(4.15, 1);
    // Service roads: no verges.
    expect(bands(road('s', [[0, 0], [300, 0]], 'service')).bands).toHaveLength(0);
  });

  it('a slip road: hard shoulder on the nearside, a narrow strip on the offside', () => {
    const bs = bands(road('s', [[0, 0], [300, 0]], 'slip')).bands; // 3.7 m lane + 4.3 m of strips
    const sh = of(bs, 'shoulder'), st = of(bs, 'strip');
    expect(sh).toHaveLength(1);
    expect(st).toHaveLength(1);
    expect(sh[0].y0).toBeCloseTo(4 - 3.6, 1); // left of the drawing direction (traffic keeps left)
    expect(sh[0].y1).toBeCloseTo(4, 1);
    expect(st[0].y0).toBeCloseTo(-4, 1);
    expect(st[0].y1).toBeCloseTo(-4 + 0.7, 1);
    expect(of(bs, 'verge').every((v) => v.y1 - v.y0 <= BAND_SPEC.rampVerge + 0.01)).toBe(true);
  });

  it('narrow reserves are paved, wide ones grass, unless set; no barrier on slow roads', () => {
    const narrow = road('c', [[0, 0], [300, 0]], 'country', { dual: true }); // 1.5 m reserve, 60 mph
    let b = bands(narrow);
    expect(of(b.bands, 'reserve')[0].surface).toBe('paved');
    expect(b.barriers).toHaveLength(1);
    b = bands(road('c', [[0, 0], [300, 0]], 'country', { dual: true, reserveSurface: 'grass' }));
    expect(of(b.bands, 'reserve')[0].surface).toBe('grass');
    b = bands(road('t', [[0, 0], [300, 0]], 'a-road', { dual: true, speedLimit: 30, reserveSurface: 'paved' }));
    expect(of(b.bands, 'reserve')[0].surface).toBe('paved');
    expect(b.barriers).toHaveLength(0);
  });

  it('the reserve and barrier open where a road crosses at a junction', () => {
    const dual = road('d', [[-300, 0], [300, 0]], 'a-primary', { dual: true });
    const side = road('s', [[0, -300], [0, 300]], 'b-road');
    const d = doc([dual, side], [junction('x', 0, 0)]);
    const { bands: bs, barriers } = bands(dual, d);
    const res = of(bs, 'reserve');
    expect(res).toHaveLength(2);
    for (const r of res) expect(r.x1 < -3 || r.x0 > 3).toBe(true);
    expect(barriers).toHaveLength(2);
    for (const b of barriers) for (const p of b.pts) expect(Math.abs(p[0])).toBeGreaterThan(3);
  });

  it('bridges keep the carriageway bands and a paved reserve but no verges; tunnels have none', () => {
    const r: Road = { ...road('m', [[0, 0], [400, 0]], 'motorway', { dual: true }), structures: [{ id: 'b', kind: 'bridge', from: 100, to: 150 }, { id: 't', kind: 'tunnel', from: 250, to: 330 }] };
    const { bands: bs, barriers } = bands(r);
    const deck = bs.filter((b) => b.structure === 'bridge');
    expect(deck.some((b) => b.kind === 'reserve' && b.surface === 'paved')).toBe(true);
    expect(deck.some((b) => b.kind === 'shoulder')).toBe(true);
    expect(deck.some((b) => b.kind === 'verge')).toBe(false);
    for (const b of deck) { expect(b.x0).toBeGreaterThan(99.9); expect(b.x1).toBeLessThan(150.1); }
    for (const b of of(bs, 'verge')) expect(b.x0 >= 149.9 || b.x1 <= 100.1).toBe(true);
    for (const b of bs) expect(b.x0 < 329.9 && b.x1 > 250.1).toBe(false);
    expect(barriers.some((b) => b.structure === 'bridge')).toBe(true);
  });

  it('a dual tapering into a single road: the reserve narrows away and the barrier stops short', () => {
    const dual = road('d', [[-400, 0], [0, 0]], 'a-primary', { dual: true });
    const single = road('s', [[0, 0], [300, 0]], 'a-road');
    const d = doc([dual, single]);
    const { bands: bs, barriers } = bands(dual, d);
    const res = of(bs, 'reserve')[0];
    const nearEnd = res.pts.filter((p) => p[0] > -2);
    expect(Math.max(...nearEnd.map((p) => Math.abs(p[1])))).toBeLessThan(0.3);
    expect(barriers).toHaveLength(1);
    const end = Math.max(...barriers[0].pts.map((p) => p[0]));
    expect(end).toBeLessThan(-5);
    expect(end).toBeGreaterThan(-60);
  });

  it('map features: one multi-polygon per level, band and surface, and the barrier lines', () => {
    const m: Road = { ...road('m', [[0, 0], [400, 0]], 'motorway', { dual: true }), structures: [{ id: 'b', kind: 'bridge', from: 100, to: 150 }] };
    const f = bandFeatures(doc([m])).features;
    const key = (x: GeoJSON.Feature) => `${x.properties!.level}|${x.properties!.band}|${x.properties!.surface ?? ''}`;
    const keys = f.map(key).sort();
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain('ground|verge|grass');
    expect(keys).toContain('ground|reserve|grass');
    expect(keys).toContain('bridge|reserve|paved');
    expect(keys).toContain('ground|barrier|');
    expect(keys).toContain('bridge|shoulder|paved');
    const verge = f.find((x) => key(x) === 'ground|verge|grass')!;
    expect(verge.geometry.type).toBe('MultiPolygon');
    // Two stretches (either side of the bridge) × two sides.
    expect((verge.geometry as GeoJSON.MultiPolygon).coordinates).toHaveLength(4);
  });
});
