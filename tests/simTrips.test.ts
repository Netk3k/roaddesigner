import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { buildRoadGraph } from '../src/sim/network/build';
import { assignPlaces, joinedToMain, mainNetwork, placePoints, type PlacePoint } from '../src/sim/engine/demand';
import { TrafficEngine } from '../src/sim/engine/engine';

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
const BOUNDS: [number, number, number, number] = [...ll(-1000, -1000), ...ll(1000, 1000)] as [number, number, number, number];
const build = (d: DesignDocument) => buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [], doc: d });
/** A square building outline (lon/lat) of side `a` metres centred on (x, y). */
const box = (x: number, y: number, a: number): LngLat[] => [ll(x - a / 2, y - a / 2), ll(x + a / 2, y - a / 2), ll(x + a / 2, y + a / 2), ll(x - a / 2, y + a / 2), ll(x - a / 2, y - a / 2)];

/**
 * A dual A road (through traffic, no frontages) crossed at signals by a B
 * road lined with houses, with a warehouse at one end, plus an island of
 * road nobody can reach.
 */
function town() {
  const g = build(doc([
    road('trunk', [[-900, 0], [900, 0]], 'a-primary', { dual: true }),
    road('high', [[0, -600], [0, 600]], 'b-road'),
    road('island', [[700, 700], [900, 700]], 'country'),
  ], [junction('x', 0, 0, { control: 'signals' })]));
  const places: PlacePoint[] = [];
  for (let y = 100; y <= 500; y += 25) places.push({ xy: [-22, y], w: 1, goods: false }, { xy: [22, -y], w: 1, goods: false });
  places.push({ xy: [35, 300], w: 6, goods: true }); // the warehouse
  places.push({ xy: [400, 25], w: 1, goods: false }); // beside the dual road only
  places.push({ xy: [800, 690], w: 1, goods: false }); // on the island
  places.push({ xy: [-400, -400], w: 1, goods: false }); // in a field
  return { g, places };
}

describe('trips from buildings: places', () => {
  it('turns building outlines into places, sized by floor area, flagged for deliveries', () => {
    const shop: LngLat = ll(200, 0);
    const estate: LngLat[] = [ll(-300, -50), ll(-150, -50), ll(-150, 50), ll(-300, 50), ll(-300, -50)];
    const pts = placePoints(
      [box(0, 0, 10), box(0, 0, 10), box(30, 0, 3), box(220, 10, 20), box(-200, 0, 40), box(600, 0, 200)],
      [estate], [shop], proj.toLocal,
    );
    // The duplicate (a building cut by a tile edge) and the shed are dropped.
    expect(pts).toHaveLength(4);
    const at = (x: number) => pts.find((p) => Math.abs(p.xy[0] - x) < 1)!;
    expect(at(0).w).toBeCloseTo(100 / 120, 2);
    expect(at(0).goods).toBe(false);
    expect(at(220).goods).toBe(true); // next to a shop
    expect(at(-200).goods).toBe(true); // on an industrial estate
    expect(at(600).w).toBe(8); // capped
  });

  it('finds the connected main network and what can reach it', () => {
    const { g } = town();
    const main = mainNetwork(g);
    const joined = joinedToMain(g, main);
    const island = g.links.filter((l) => l.spec.refId === 'island');
    const high = g.links.filter((l) => l.spec.refId === 'high');
    expect(island.length).toBeGreaterThan(0);
    for (const l of island) expect(joined[l.id]).toBe(0);
    for (const l of high) expect(joined[l.id]).toBeGreaterThan(0);
    // No loops here, so the crossroads is one piece through its road ends:
    // trips start on the ways in from them and end on the ways out.
    for (const l of [...high, ...g.links.filter((k) => k.spec.refId === 'trunk')]) {
      expect(main[l.id]).toBe(1);
      expect(joined[l.id]).toBe(g.nodes[l.from].control === 'gateway' ? 1 : 2);
    }
  });

  it('gives each place to the road it fronts onto, shared by both directions', () => {
    const { g, places } = town();
    const pl = assignPlaces(g, places);
    const refOf = (l: number) => g.links[l].spec.refId;
    // Only the B road takes frontages: not the dual A road, the island or the field.
    expect(new Set(pl.links.map(refOf))).toEqual(new Set(['high']));
    expect(pl.total).toBeCloseTo(2 * 17 + 6, 5);
    expect(pl.goodsTotal).toBeCloseTo(6, 5);
    // Both directions of the north half share its houses and the warehouse.
    const north = pl.links.map((l, i) => ({ l, i })).filter(({ l }) => Math.min(...g.links[l].line.map((p) => p[1])) > -1);
    expect(north).toHaveLength(2);
    expect(pl.w[north[0].i]).toBeCloseTo(pl.w[north[1].i], 5);
    expect(pl.goods[north[0].i]).toBeCloseTo(3, 5);
    for (const { l, i } of north) {
      expect(pl.lo[i]).toBeGreaterThanOrEqual(4);
      expect(pl.hi[i]).toBeLessThanOrEqual(g.links[l].length - 4);
      expect(pl.hi[i] - pl.lo[i]).toBeGreaterThan(300);
    }
  });
});

describe('trips from buildings: traffic', () => {
  it('starts and ends trips at buildings; through traffic only joins on the through road', () => {
    const { g, places } = town();
    const e = new TrafficEngine(g, { seed: 4, density: 1.2, places });
    expect(e.buildingTrips).toBe(true);
    // Where trips start: houses on the B road, or the dual road's ends (not the B road's ends).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const origins = (e as any).origins as { link: number; place: number }[];
    for (const o of origins) {
      if (o.place >= 0) expect(g.links[o.link].spec.refId).toBe('high');
      else expect(g.links[o.link].spec.refId).toBe('trunk');
    }
    expect(origins.some((o) => o.place < 0)).toBe(true);
    e.populate();
    const firstS = new Map<number, number>(e.vehicles.map((v) => [v.id, -1]));
    let fromHouses = 0, fromTrunk = 0;
    const done = new Set<number>();
    let parked = 0;
    const last = new Map<number, { link: number; s: number; v: number }>();
    for (let k = 0; k < 3000; k++) {
      e.step();
      const here = new Set<number>();
      for (const v of e.vehicles) {
        here.add(v.id);
        if (!firstS.has(v.id)) {
          firstS.set(v.id, v.s);
          // Pulled out of a house part way along the B road, or came in along the A road.
          if (g.links[v.link].spec.refId === 'high') { fromHouses++; expect(v.s).toBeGreaterThan(3); } else fromTrunk++;
        }
        if (!v.onPath) last.set(v.id, { link: v.link, s: v.s, v: v.v });
      }
      for (const [id, p] of last) {
        if (here.has(id) || done.has(id)) continue;
        done.add(id);
        // Left short of the end of the road: pulled in at a building.
        if (p.s < g.links[p.link].length - 5) {
          parked++;
          expect(g.links[p.link].spec.refId).toBe('high');
        }
      }
    }
    expect(fromHouses).toBeGreaterThan(20);
    expect(fromTrunk).toBeGreaterThan(20);
    expect(parked).toBeGreaterThan(10);
    expect(e.counters.removedStuck).toBe(0);
  });

  it('vans and lorries only load at delivery places (or are passing through)', () => {
    const { g, places } = town();
    const e = new TrafficEngine(g, { seed: 11, density: 1, places });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const eng = e as any;
    const pl = assignPlaces(g, places);
    const goodsAt = new Map(pl.links.map((l, i) => [l, pl.goods[i]]));
    let goodsTrips = 0;
    for (let k = 0; k < 600; k++) {
      const r = eng.newRoute();
      if (!r || (r.kind !== 'van' && r.kind !== 'lorry')) continue;
      goodsTrips++;
      const first = r.route[0], end = r.route[r.route.length - 1];
      if (r.atPlace) expect(goodsAt.get(first)).toBeGreaterThan(0);
      else expect(g.links[first].spec.refId).toBe('trunk');
      if (g.links[end].spec.refId === 'high') expect(goodsAt.get(end)).toBeGreaterThan(0);
      else expect(g.links[end].spec.refId).toBe('trunk');
    }
    expect(goodsTrips).toBeGreaterThan(10);
  });

  it('without buildings, traffic runs between road ends exactly as before', () => {
    const { g } = town();
    const a = new TrafficEngine(g, { seed: 5, density: 1 });
    const b = new TrafficEngine(g, { seed: 5, density: 1, places: [] });
    expect(a.buildingTrips).toBe(false);
    expect(b.buildingTrips).toBe(false);
    a.populate(); b.populate();
    for (let k = 0; k < 600; k++) { a.step(); b.step(); }
    expect(b.vehicles.map((v) => [v.id, v.link, v.s])).toEqual(a.vehicles.map((v) => [v.id, v.link, v.s]));
    expect(b.counters).toEqual(a.counters);
  });
});
