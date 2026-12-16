import polygonClipping, { type Polygon as ClipPolygon } from 'polygon-clipping';
import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { markingZones } from '../src/core/network/laneMarkings';
import { roadFootprints, ringArea, type Footprint } from '../src/core/network/roadBands';
import { roadGeometry } from '../src/core/network/roadGeometry';
import { exportRoadsGeoJSON } from '../src/core/project/geojsonExport';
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
function prints(r: Road, d: DesignDocument = doc([r])): (Footprint & { pts: [number, number][]; area: number })[] {
  const g = roadGeometry(r);
  return roadFootprints(r, designTapers(d).get(r.id), markingZones(d).get(r.id))
    .map((f) => ({ ...f, pts: f.ring.map((p) => proj.toLocal(g.proj.toLngLat(p))), area: Math.abs(ringArea(f.ring)) }));
}
const sum = (fs: { area: number }[]) => fs.reduce((s, f) => s + f.area, 0);

const ys = (f: { pts: [number, number][] }) => f.pts.map((p) => p[1]);

describe('road footprints (GIS export)', () => {
  it('a dual motorway: two carriageways, shoulders, strips and a grass reserve that tile its full width', () => {
    const m = road('m', [[-500, 0], [500, 0]], 'motorway', { dual: true });
    const fs = prints(m);
    const parts = fs.map((f) => `${f.part}|${f.dir ?? ''}|${f.surface}`).sort();
    expect(parts).toEqual([
      'carriageway|backward|paved', 'carriageway|forward|paved', 'reserve||grass',
      'shoulder|backward|paved', 'shoulder|forward|paved', 'strip|backward|paved', 'strip|forward|paved',
    ]);
    // Together exactly the road's width × its length (no gaps, no overlaps) ...
    const W = m.properties.width;
    expect(sum(fs)).toBeCloseTo(1000 * W, -1);
    for (const f of fs) for (const y of ys(f)) expect(Math.abs(y)).toBeLessThanOrEqual(W / 2 + 0.01);
    // ... running lanes of 3 × 3.65 m each way, traffic keeping left (forward = north).
    for (const c of fs.filter((f) => f.part === 'carriageway')) {
      expect(c.area).toBeCloseTo(1000 * 3 * 3.65, -1);
      expect(Math.sign(ys(c)[0])).toBe(c.dir === 'forward' ? 1 : -1);
    }
    const reserve = fs.find((f) => f.part === 'reserve')!;
    expect(Math.max(...ys(reserve).map(Math.abs))).toBeCloseTo(m.properties.medianWidth / 2, 1);
  });

  it('a single-carriageway road: one carriageway for both directions and a strip each side', () => {
    const a = road('a', [[-500, 0], [500, 0]], 'a-road');
    const fs = prints(a);
    expect(fs.filter((f) => f.part === 'carriageway')).toHaveLength(1);
    expect(fs.filter((f) => f.part === 'strip')).toHaveLength(2);
    expect(fs.every((f) => f.dir === undefined)).toBe(true);
    expect(sum(fs)).toBeCloseTo(1000 * a.properties.width, -1);
  });

  it('follows lane changes and ghost islands: the carriageway widens', () => {
    const plain = road('a', [[-400, 0], [400, 0]], 'a-road');
    const side = road('side', [[0, -400], [0, 0]], 'country');
    const area = (d: DesignDocument) => sum(prints(plain, d).filter((f) => f.part === 'carriageway'));
    const without = area(doc([plain, side], [junction('j', 0, 0)]));
    const withGhost = area(doc([plain, side], [junction('j', 0, 0, { ghostIsland: true })]));
    // At least the turn lanes' length at a full lane's width.
    expect(withGhost - without).toBeGreaterThan(3 * 100);
    const m = road('m', [[-500, 0], [500, 0]], 'motorway', { dual: true });
    const lc: Road = { ...m, laneChanges: [{ id: 'c', at: 300, dir: 'forward', delta: 1, side: 'nearside', taper: 50 }] };
    const fwd = (r: Road) => prints(r).find((f) => f.part === 'carriageway' && f.dir === 'forward')!.area;
    expect(fwd(lc) - fwd(m)).toBeGreaterThan(3.65 * 600);
  });

  it('stops where a road enters a junction, and gives a gore where a slip road joins', () => {
    const main = road('main', [[-400, 0], [400, 0]], 'a-road');
    const side = road('side', [[0, -400], [0, 0]], 'country');
    const d = doc([main, side], [junction('j', 0, 0)]);
    // The side road ends at its give-way line, outside the main road.
    for (const f of prints(side, d)) for (const p of f.pts) expect(p[1]).toBeLessThan(-main.properties.width / 2 + 0.01);
    const m = road('m', [[-500, 0], [500, 0]], 'motorway', { dual: true });
    const on = road('on', [[-260, 60], [-80, 14], [0, 8]], 'slip');
    const gores = prints(on, doc([m, on])).filter((f) => f.part === 'gore');
    expect(gores).toHaveLength(1);
    expect(gores[0].area).toBeGreaterThan(10);
  });

  it('tunnels are included, bridges carry a paved reserve', () => {
    const m: Road = { ...road('m', [[0, 0], [600, 0]], 'motorway', { dual: true }), structures: [{ id: 'b', kind: 'bridge', from: 100, to: 200 }, { id: 't', kind: 'tunnel', from: 300, to: 400 }] };
    const fs = prints(m);
    expect(fs.some((f) => f.structure === 'tunnel' && f.part === 'carriageway')).toBe(true);
    expect(fs.find((f) => f.structure === 'bridge' && f.part === 'reserve')?.surface).toBe('paved');
    expect(sum(fs.filter((f) => f.part !== 'reserve' || f.structure !== 'tunnel'))).toBeGreaterThan(0);
  });

  it('are in the GeoJSON export as anticlockwise, closed polygons with their part and area', () => {
    const m = road('m', [[-500, 0], [500, 0]], 'motorway', { dual: true });
    const fc = exportRoadsGeoJSON(doc([m]));
    const fp = fc.features.filter((f) => f.properties!.featureType === 'road-footprint') as GeoJSON.Feature<GeoJSON.Polygon>[];
    expect(fp).toHaveLength(7);
    for (const f of fp) {
      const ring = f.geometry.coordinates[0];
      expect(ring[0]).toEqual(ring[ring.length - 1]);
      expect(ringArea(ring as [number, number][])).toBeGreaterThan(0);
      expect(f.properties).toMatchObject({ roadId: 'm', roadClass: 'motorway', level: 'ground', source: 'roaddesigner' });
      expect(f.properties!.areaSqMetres).toBeGreaterThan(100);
    }
    expect(fp.reduce((s, f) => s + f.properties!.areaSqMetres, 0)).toBeCloseTo(1000 * m.properties.width, -1);
  });

  it('where a slip road runs onto the motorway, the export keeps only the part outside it, and nothing overlaps', () => {
    const m = road('m', [[-500, 0], [500, 0]], 'motorway', { dual: true });
    const on = road('on', [[-260, 60], [-80, 14], [0, 8]], 'slip');
    const main = road('main', [[-400, 300], [400, 300]], 'a-road');
    const side = road('side', [[0, 600], [0, 300]], 'country');
    const fc = exportRoadsGeoJSON(doc([m, on, main, side], [junction('j', 0, 300)]));
    const polys = (f: GeoJSON.Feature) => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : (f.geometry as GeoJSON.MultiPolygon).coordinates) as ClipPolygon[];
    const fp = fc.features.filter((f) => f.properties!.featureType === 'road-footprint');
    const merge = fp.filter((f) => f.properties!.part === 'merge');
    expect(merge).toHaveLength(1);
    expect(merge[0].properties!.areaSqMetres).toBeGreaterThan(50);
    // Areas in m² of lon/lat polygons, near O.
    const k = 111320 * Math.cos((O[1] * Math.PI) / 180) * 110540;
    const areaOf = (ps: ClipPolygon[]) => ps.reduce((s, p) => s + p.reduce((t, r, i) => t + (i ? -1 : 1) * Math.abs(ringArea(r as [number, number][])), 0), 0) * k;
    // Road footprints and junction areas: no two overlap by more than a sliver.
    const all = [...fp, ...fc.features.filter((f) => f.properties!.featureType === 'junction-area')];
    let worst = 0;
    for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
      const x = polygonClipping.intersection(polys(all[i]) as never, polys(all[j]) as never);
      worst = Math.max(worst, areaOf(x as ClipPolygon[]));
    }
    expect(worst).toBeLessThan(2);
  });
});
