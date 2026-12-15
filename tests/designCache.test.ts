import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { junctionShapesLngLat, roadsNear } from '../src/core/network/junctionGeometry';
import { roadGeometry } from '../src/core/network/roadGeometry';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { junctionFeatures, networkFeatures, selectionFeatures } from '../src/map/networkData';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0] = 'country', dual = false): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, '', dual), curved: false }, structures: [],
});
const junction = (x: number, y: number): Junction => ({
  id: 'j', name: '', position: ll(x, y), control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
  islandRadius: 9, markings: true, osmArms: [], excludedArms: [],
});
const doc = (roads: Road[], junctions: Junction[] = []): DesignDocument => ({ roads, junctions, osmEdits: [] });
const own = (d: DesignDocument, id: string) => networkFeatures(d).features.filter((f) => f.properties!.id === id);

describe('design drawing caches (redraw only what changed)', () => {
  it('reuses a road\'s centreline until its points or curve setting change', () => {
    const r = road('a', [[0, 0], [100, 0], [200, 50]]);
    const g = roadGeometry(r);
    expect(roadGeometry({ ...r, properties: { ...r.properties, name: 'New name' } })).toBe(g);
    expect(roadGeometry({ ...r, properties: { ...r.properties, curved: true } })).not.toBe(g);
    const moved = { ...r, controlPoints: [...r.controlPoints.slice(0, 2), ll(200, 80)] };
    expect(roadGeometry(moved).line.at(-1)).toEqual(ll(200, 80));
  });

  it('redraws an edited road and the road it tapers into, and reuses all others', () => {
    // A dual carriageway that continues into a single road (it tapers), and a road far away.
    const dual = road('d', [[-400, 0], [0, 0]], 'a-primary', true);
    const single = road('s', [[0, 0], [400, 0]], 'country');
    const far = road('f', [[0, 2000], [400, 2000]], 'b-road');
    const d1 = doc([dual, single, far]);
    const before = { d: own(d1, 'd'), s: own(d1, 's'), f: own(d1, 'f') };
    expect(before.d.some((f) => f.properties!.taper)).toBe(true);

    // Renaming the far road: only it is redrawn.
    const far2 = { ...far, properties: { ...far.properties, name: 'High Street' } };
    const d2 = doc([dual, single, far2]);
    expect(own(d2, 'd')).toEqual(before.d);
    expect(own(d2, 'd').every((f, i) => f === before.d[i])).toBe(true);
    expect(own(d2, 's').every((f, i) => f === before.s[i])).toBe(true);
    expect(own(d2, 'f')[0].properties!.name).toBe('High Street');

    // Widening the single road changes the dual's taper: the dual is redrawn too, the far road isn't.
    const wide = { ...single, properties: { ...single.properties, width: single.properties.width + 3 } };
    const d3 = doc([dual, wide, far2]);
    expect(own(d3, 'd')[0]).not.toBe(before.d[0]);
    expect(own(d3, 'f')[0]).toBe(own(d2, 'f')[0]);
    // The result matches drawing from scratch (a road object never seen before).
    const fresh = networkFeatures(doc([{ ...dual }, { ...wide }, { ...far2 }])).features;
    expect(networkFeatures(d3).features).toEqual(fresh);
  });

  it('the selection highlight is the selected road\'s lines, and nothing when none is selected', () => {
    const a = road('a', [[0, 0], [300, 0]]), b = road('b', [[0, 100], [300, 100]]);
    const d = doc([a, b]);
    expect(selectionFeatures(d, 'b').features).toEqual(own(d, 'b'));
    expect(selectionFeatures(d, null).features).toHaveLength(0);
  });

  it('recomputes a junction only when a road at it changes', () => {
    const a = road('a', [[-200, 0], [200, 0]]), b = road('b', [[0, 0], [0, 200]]), far = road('far', [[2000, 0], [2400, 0]]);
    const j = junction(0, 0);
    expect(roadsNear(j.position, [a, b, far]).map((r) => r.id)).toEqual(['a', 'b']);
    const s1 = junctionShapesLngLat(j, [a, b, far]);
    expect(junctionShapesLngLat(j, [a, b, { ...far, properties: { ...far.properties, name: 'x' } }])).toBe(s1);
    const b2 = { ...b, controlPoints: [b.controlPoints[0], ll(60, 200)] };
    const s2 = junctionShapesLngLat(j, [a, b2, far]);
    expect(s2).not.toBe(s1);
    expect(junctionFeatures(doc([a, b2, far], [j])).features).toEqual(junctionFeatures(doc([{ ...a }, { ...b2 }, { ...far }], [{ ...j }])).features);
  });
});
