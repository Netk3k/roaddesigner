import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { TrafficEngine } from '../src/sim/engine/engine';
import { createRandom } from '../src/sim/engine/random';
import { IncidentGenerator, INCIDENT_SPACING, incidentSpot, type IncidentSettings } from '../src/sim/events/incidents';
import { EventManager } from '../src/sim/events/manager';
import type { TrafficEventDef } from '../src/sim/events/types';
import { buildRoadGraph } from '../src/sim/network/build';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0]): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, ''), curved: false }, structures: [],
});
const junction = (id: string, x: number, y: number): Junction => ({
  id, name: '', position: ll(x, y), control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
  islandRadius: 9, markings: true, osmArms: [], excludedArms: [],
});
const BOUNDS: [number, number, number, number] = [...ll(-1500, -1000), ...ll(1500, 1000)] as [number, number, number, number];
const sw = proj.toLocal([BOUNDS[0], BOUNDS[1]]), ne = proj.toLocal([BOUNDS[2], BOUNDS[3]]);
const INNER: [number, number, number, number] = [-900, -600, 900, 600];

// A main road east–west and a country lane going north from it.
const graph = buildRoadGraph({
  origin: O, bounds: BOUNDS, osmRoads: [],
  doc: { roads: [road('main', [[-1400, 0], [1400, 0]], 'a-primary'), road('lane', [[300, 0], [300, 900]], 'country')], junctions: [junction('j', 300, 0)], osmEdits: [] } as DesignDocument,
});

const settings = (patch: Partial<IncidentSettings> = {}): IncidentSettings => ({
  on: true, often: 'often', types: ['breakdown', 'collision', 'roadworks', 'emergency', 'pursuit'], ...patch,
});

/** Picks over `seconds` of simulated time, ticking once a second with nothing else going on. */
function picks(gen: IncidentGenerator, seconds: number, running = 0) {
  const out = [];
  for (let t = 1; t <= seconds; t++) {
    const p = gen.tick(graph, t, running, INNER, []);
    if (p) out.push(p);
  }
  return out;
}

describe('random incidents', () => {
  it('places incidents on roads inside the middle of the area, away from other events', () => {
    const rnd = createRandom(4);
    const avoid: [number, number][] = [[-500, 0]];
    for (let i = 0; i < 200; i++) {
      const p = incidentSpot(graph, 'breakdown', INNER, avoid, rnd)!.xy;
      expect(p[0]).toBeGreaterThanOrEqual(INNER[0]);
      expect(p[0]).toBeLessThanOrEqual(INNER[2]);
      expect(p[1]).toBeGreaterThanOrEqual(INNER[1]);
      expect(p[1]).toBeLessThanOrEqual(INNER[3]);
      // On the main road or the lane.
      expect(Math.min(Math.abs(p[1]), Math.abs(p[0] - 300))).toBeLessThan(8);
      expect(Math.hypot(p[0] + 500, p[1])).toBeGreaterThanOrEqual(INCIDENT_SPACING);
    }
  });

  it('puts roadworks and pursuits on main roads only', () => {
    const rnd = createRandom(8);
    for (const type of ['roadworks', 'pursuit'] as const) {
      for (let i = 0; i < 100; i++) expect(Math.abs(incidentSpot(graph, type, INNER, [], rnd)!.xy[1])).toBeLessThan(8);
    }
  });

  it('happens about as often as chosen, only the kinds chosen, and not beyond the limit', () => {
    const often = new IncidentGenerator(1);
    often.configure(settings(), 0);
    const a = picks(often, 4 * 3600);
    // About one every 5 minutes: ~48 in 4 hours.
    expect(a.length).toBeGreaterThan(25);
    expect(a.length).toBeLessThan(80);
    expect(new Set(a.map((p) => p.type)).size).toBeGreaterThanOrEqual(4);

    const rare = new IncidentGenerator(1);
    rare.configure(settings({ often: 'rare' }), 0);
    expect(picks(rare, 4 * 3600).length).toBeLessThan(a.length / 3);

    const breakdowns = new IncidentGenerator(2);
    breakdowns.configure(settings({ types: ['breakdown'] }), 0);
    const b = picks(breakdowns, 3600);
    expect(b.length).toBeGreaterThan(0);
    expect(b.every((p) => p.type === 'breakdown' && p.def.breakdown)).toBe(true);

    const full = new IncidentGenerator(3);
    full.configure(settings(), 0);
    expect(picks(full, 3600, 7)).toHaveLength(0);

    const off = new IncidentGenerator(3);
    off.configure(settings({ on: false }), 0);
    expect(picks(off, 3600)).toHaveLength(0);
    const none = new IncidentGenerator(3);
    none.configure(settings({ types: [] }), 0);
    expect(picks(none, 3600)).toHaveLength(0);
  });

  it('a random incident runs like a placed one', () => {
    const engine = new TrafficEngine(graph, { seed: 5, density: 0.6 });
    engine.populate();
    const gen = new IncidentGenerator(5);
    gen.configure(settings({ types: ['breakdown'] }), 0);
    let pick = null;
    for (let t = 1; !pick && t < 7200; t++) pick = gen.tick(graph, t, 0, INNER, []);
    expect(pick).not.toBeNull();
    const def: TrafficEventDef = {
      id: 'r1', number: 1, type: pick!.type, at: proj.toLngLat(pick!.xy), road: 'A1', paused: false, timing: 'realistic', seed: 1, ...pick!.def, auto: true,
    };
    const events = new EventManager();
    events.setDefs([def]);
    events.attach({ engine, toLocal: proj.toLocal, toLngLat: proj.toLngLat, bounds: [sw[0], sw[1], ne[0], ne[1]] });
    for (let t = 0; t < 120; t += 0.5) { const before = engine.time; engine.advance(0.5); events.update(engine.time - before); }
    expect(events.statuses()[0].state).toBe('active');
  });
});
