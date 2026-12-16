import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { markingZones, roadMarkings, type MarkingLine } from '../src/core/network/laneMarkings';
import { roadGeometry } from '../src/core/network/roadGeometry';
import { designTapers } from '../src/map/networkData';
import { parseProject, serializeProject } from '../src/core/project/projectFile';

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
type M = MarkingLine & { pts: [number, number][] };
function marks(r: Road, d: DesignDocument): M[] {
  const g = roadGeometry(r);
  return roadMarkings(r, designTapers(d).get(r.id), markingZones(d).get(r.id)).map((m) => ({ ...m, pts: m.xy.map((p) => proj.toLocal(g.proj.toLngLat(p))) }));
}

const of = (ms: M[], kind: string) => ms.filter((m) => m.kind === kind);

describe('merge and diverge gores (diag 1040 / 1042)', () => {
  const main = road('m', [[-500, 0], [500, 0]], 'motorway', { dual: true });
  const on = road('on', [[-260, 60], [-80, 14], [0, 8]], 'slip');
  const off = road('off', [[150, 8], [230, 14], [400, 60]], 'slip');
  const d = doc([main, on, off]);

  it('a slip road joining or leaving a motorway gets a paved gore between it and the main road', () => {
    const [gOn] = markingZones(d).get('on')!.gores;
    const [gOff] = markingZones(d).get('off')!.gores;
    expect(gOn).toBeTruthy();
    expect(gOff).toBeTruthy();
    expect(gOn.joining).toBe(true);
    expect(gOff.joining).toBe(false);
    // Painted in the main road's class.
    expect(gOn.roadClass).toBe('motorway');
    for (const g of [gOn, gOff]) {
      expect(g.chevrons).toBe(true);
      expect(g.a.length).toBeGreaterThan(2);
      expect(g.b.length).toBeGreaterThan(2);
    }
    // The main road gets none of its own.
    expect(markingZones(d).get('m')?.gores ?? []).toHaveLength(0);
  });

  it('chevrons point the way traffic goes: towards the tip where it joins, away from it where it leaves', () => {
    for (const r of [on, off]) {
      const ms = marks(r, d);
      expect(of(ms, 'gore')).toHaveLength(2);
      const ch = of(ms, 'chevron');
      expect(ch.length).toBeGreaterThanOrEqual(2);
      // (Eastbound: the apex is east of both arms.)
      for (const c of ch) expect(c.pts[1][0]).toBeGreaterThan(Math.max(c.pts[0][0], c.pts[2][0]));
      // Inside the gore, between the slip and the main road.
      for (const c of ch) expect(c.pts[1][1]).toBeGreaterThan(5), expect(c.pts[1][1]).toBeLessThan(40);
    }
  });

  it('a two-way road joining the same way is hatched instead', () => {
    const a = road('a', [[-260, 60], [-80, 14], [0, 8]], 'a-road');
    const dd = doc([main, a]);
    const [g] = markingZones(dd).get('a')!.gores;
    expect(g?.chevrons).toBe(false);
    const ms = marks(a, dd);
    expect(of(ms, 'chevron')).toHaveLength(0);
    expect(of(ms, 'hatch').length).toBeGreaterThanOrEqual(3);
  });
});

describe('lane arrows on approaches with more than one lane', () => {
  it('a signal crossroads of dual roads: arrows in both lanes before each stop line, left and ahead / ahead and right', () => {
    const ew = road('ew', [[-400, 0], [400, 0]], 'a-primary', { dual: true });
    const ns = road('ns', [[0, -400], [0, 400]], 'a-primary', { dual: true });
    const d = doc([ew, ns], [junction('j', 0, 0, { control: 'signals' })]);
    const sites = markingZones(d).get('ew')!.arrows;
    expect(sites).toHaveLength(2);
    for (const a of sites) expect(a.left && a.ahead && a.right).toBe(true);
    const ar = of(marks(ew, d), 'arrow');
    expect(ar.length).toBeGreaterThan(8);
    for (const m of ar) {
      expect(m.area).toBe(true);
      // On the approach side of each carriageway (keep left): eastbound west of the
      // junction north of the centre, westbound east of it south of the centre.
      const [x, y] = m.pts[0];
      expect(Math.abs(x)).toBeGreaterThan(10);
      expect(Math.abs(x)).toBeLessThan(70);
      expect(Math.sign(x)).toBe(-Math.sign(y));
    }
  });

  it('none on a single-lane approach', () => {
    const main = road('main', [[-400, 0], [400, 0]], 'a-road');
    const side = road('side', [[0, -400], [0, 0]], 'country');
    const d = doc([main, side], [junction('j', 0, 0, { control: 'signals' })]);
    expect(of(marks(main, d), 'arrow')).toHaveLength(0);
    expect(of(marks(side, d), 'arrow')).toHaveLength(0);
  });
});

describe('ghost islands', () => {
  const main = road('main', [[-400, 0], [400, 0]], 'a-road');
  const side = road('side', [[0, -400], [0, 0]], 'country');
  const d = doc([main, side], [junction('j', 0, 0, { ghostIsland: true })]);

  it('a priority T: the main road opens a right-turn lane only for traffic that can turn right', () => {
    const [g] = designTapers(d).get('main')!.ghosts!;
    expect(g.at).toBeCloseTo(400, 0);
    // Eastbound traffic turns right into the side road (south); westbound cannot.
    expect(g.fwd).toBe(true);
    expect(g.back).toBe(false);
    expect(g.turn).toBeGreaterThan(20);
    expect(g.taper).toBeGreaterThan(20);
    // Off by default.
    expect(designTapers(doc([main, side], [junction('j', 0, 0)])).get('main')?.ghosts ?? []).toHaveLength(0);
  });

  it('is marked: no centre line across it, warning lines round the island, hatching and a right-turn arrow', () => {
    const ms = marks(main, d);
    const [g] = designTapers(d).get('main')!.ghosts!;
    const reach = g.mouth + g.turn + g.taper - 1;
    for (const m of of(ms, 'centre')) for (const p of m.pts) expect(Math.abs(p[0])).toBeGreaterThan(reach);
    expect(of(ms, 'warning').length).toBeGreaterThan(10);
    expect(of(ms, 'hatch').length).toBeGreaterThan(5);
    const ar = of(ms, 'arrow');
    expect(ar.length).toBeGreaterThan(0);
    // In the eastbound pocket: west of the junction, in the middle of the road.
    for (const m of ar) expect(m.pts[0][0]).toBeLessThan(0), expect(Math.abs(m.pts[0][1])).toBeLessThan(3);
  });

  it('is saved with the project', () => {
    const project = { id: 'p', name: 'x', createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z', view: { center: O, zoom: 15, bearing: 0, pitch: 0 }, document: d };
    const back = parseProject(JSON.parse(JSON.stringify(serializeProject(project))));
    expect(back.document.junctions[0].ghostIsland).toBe(true);
  });
});
