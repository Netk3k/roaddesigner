import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { cross, sub } from '../src/core/geometry/polyline';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { buildRoadGraph, linkLevel } from '../src/sim/network/build';

const LEVEL_TOLERANCE = 9;
import { decodeTileRoads, tilesBounds, type TileKey } from '../src/sim/network/tiles';
import type { RoadGraph } from '../src/sim/network/types';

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
const linksOf = (g: RoadGraph, refId: string) => g.links.filter((l) => l.spec.refId === refId);
/** Does any connector path lead from one road to another? */
const connects = (g: RoadGraph, from: number, to: string) =>
  g.links[from].paths.some((p) => g.links[g.paths[p].to].spec.refId === to);

describe('simulation road graph – designed roads', () => {
  it('a T-junction: keep-left carriageways, side road gives way, every turn possible', () => {
    const g = build(doc([
      road('main', [[-200, 0], [200, 0]], 'a-road'),
      road('side', [[0, -200], [0, 0]], 'country'),
    ], [junction('j', 0, 0)]));
    const jn = g.nodes.find((n) => n.junctionId === 'j')!;
    expect(jn.control).toBe('priority');
    expect(jn.in.length).toBe(3);
    expect(jn.out.length).toBe(3);
    // Eastbound traffic (travelling +x) drives on the north (left) side.
    const east = linksOf(g, 'main').find((l) => l.line[l.line.length - 1][0] > l.line[0][0] && l.to === jn.id)!;
    expect(east.line[0][1]).toBeGreaterThan(0);
    const sideIn = linksOf(g, 'side').find((l) => l.to === jn.id)!;
    expect(sideIn.yields).toBe(true);
    expect(east.yields).toBe(false);
    expect(connects(g, sideIn.id, 'main')).toBe(true);
    expect(g.links[sideIn.id].paths.length).toBe(2); // left and right, no U-turn
    expect(g.links[sideIn.id].paths.map((p) => g.paths[p].turn).sort()).toEqual(['left', 'right']);
    expect(connects(g, east.id, 'side')).toBe(true);
    // Left turns from the side road and right turns across it conflict with oncoming traffic.
    const westIn = linksOf(g, 'main').find((l) => l.to === jn.id && l.id !== east.id)!;
    const rightFromSide = g.paths.find((p) => p.from === sideIn.id && p.turn === 'right')!;
    expect(rightFromSide.conflicts.some((c) => g.paths[c].from === westIn.id || g.paths[c].from === east.id)).toBe(true);
    // Road ends are gateways where traffic enters and leaves.
    expect(g.nodes.filter((n) => n.control === 'gateway').length).toBe(3);
  });

  it('a one-way road has a single link in its direction', () => {
    const g = build(doc([road('ow', [[0, 0], [100, 0]], 'country', { oneway: true })]));
    expect(linksOf(g, 'ow')).toHaveLength(1);
    const l = linksOf(g, 'ow')[0];
    expect(l.line[l.line.length - 1][0]).toBeGreaterThan(l.line[0][0]);
  });

  it('a dual carriageway is two one-way carriageways and a slip road only joins its own side', () => {
    const m = road('m', [[-300, 0], [300, 0]], 'motorway', { dual: true });
    // Off-slip to the north: the eastbound carriageway (keep left = north side) leaves here.
    const slip = road('slip', [[-100, 0], [-20, 40], [60, 90]], 'slip');
    const g = build(doc([m, slip]));
    const carriageways = linksOf(g, 'm');
    expect(carriageways.length).toBe(4); // two pieces either side of the diverge, both directions
    expect(carriageways.every((l) => l.lanes === 3)).toBe(true);
    const eastIn = carriageways.find((l) => l.line[0][0] < -150 && l.line[l.line.length - 1][0] > l.line[0][0])!;
    const westIn = carriageways.find((l) => l.line[0][0] > 0 && l.line[l.line.length - 1][0] < l.line[0][0])!;
    expect(eastIn.line[0][1]).toBeGreaterThan(5);
    expect(westIn.line[0][1]).toBeLessThan(-5);
    expect(connects(g, eastIn.id, 'slip')).toBe(true);
    expect(connects(g, westIn.id, 'slip')).toBe(false);
    // Traffic carries straight on along its own carriageway past the slip.
    expect(connects(g, eastIn.id, 'm')).toBe(true);
    const through = g.paths.filter((p) => p.from === eastIn.id && g.links[p.to].spec.refId === 'm');
    expect(through.every((p) => g.links[p.to].line[0][1] > 0)).toBe(true);
  });

  it('a road joining one carriageway of a dual (no junction) is left in, left out', () => {
    const m = road('m', [[-300, 0], [300, 0]], 'a-primary', { dual: true });
    // Ends on the northern (eastbound) carriageway, as the drawing tool stores "nearest only".
    const side = road('side', [[0, 200], [0, 8]], 'country');
    const g = build(doc([m, side]));
    const sideIn = linksOf(g, 'side').find((l) => l.line[l.line.length - 1][1] < l.line[0][1])!;
    const sideOut = linksOf(g, 'side').find((l) => l !== sideIn)!;
    const toward = (l: { line: [number, number][] }) => l.line[l.line.length - 1][0] - l.line[0][0];
    const reached = g.paths.filter((p) => p.from === sideIn.id).map((p) => g.links[p.to]);
    expect(reached.length).toBeGreaterThan(0);
    expect(reached.every((l) => l.spec.refId === 'm' && toward(l) > 0)).toBe(true); // eastbound only
    const into = g.paths.filter((p) => p.to === sideOut.id).map((p) => g.links[p.from]);
    expect(into.length).toBeGreaterThan(0);
    expect(into.every((l) => l.spec.refId === 'm' && toward(l) > 0)).toBe(true); // from the eastbound side only
  });

  it('no U-turns where a road splits into a V of two one-way branches', () => {
    const g = build(doc([
      road('c', [[0, 0], [0, -200]], 'country'),
      road('down', [[40, 200], [0, 0]], 'country', { oneway: true }),
      road('up', [[0, 0], [-40, 200]], 'country', { oneway: true }),
    ]));
    const [down] = linksOf(g, 'down');
    const northbound = linksOf(g, 'c').find((l) => l.line[l.line.length - 1][1] > l.line[0][1])!;
    expect(connects(g, down.id, 'up')).toBe(false);
    expect(connects(g, down.id, 'c')).toBe(true);
    expect(connects(g, northbound.id, 'up')).toBe(true);
  });

  it('marks where links run over a bridge or through a tunnel, not the road passing underneath', () => {
    const over = road('over', [[-200, 0], [200, 0]], 'a-road');
    over.structures = [{ id: 'b', kind: 'bridge', from: 170, to: 230 }];
    const tun = road('tun', [[-200, 300], [200, 300]], 'country');
    tun.structures = [{ id: 't', kind: 'tunnel', from: 100, to: 300 }];
    const g = build(doc([over, road('under', [[0, -200], [0, 200]], 'country'), tun]));
    for (const l of linksOf(g, 'over')) {
      expect(linkLevel(l, l.length / 2)).toBe(1);
      expect(linkLevel(l, 5)).toBe(0);
      expect(linkLevel(l, l.length - 5)).toBe(0);
      const [a, b] = l.levels!;
      expect(Math.abs((b - a) - 60)).toBeLessThan(LEVEL_TOLERANCE);
    }
    for (const l of linksOf(g, 'under')) expect(l.levels).toBeUndefined();
    for (const l of linksOf(g, 'tun')) expect(linkLevel(l, l.length / 2)).toBe(-1);
  });

  it('roads crossing without a junction do not connect', () => {
    const g = build(doc([road('a', [[-100, 0], [100, 0]], 'country'), road('b', [[0, -100], [0, 100]], 'country')]));
    for (const l of linksOf(g, 'a')) expect(connects(g, l.id, 'b')).toBe(false);
    expect(g.nodes.filter((n) => n.control === 'priority').length).toBe(0);
  });

  it('a roundabout becomes a clockwise ring that entering traffic gives way to', () => {
    const g = build(doc([
      road('ew', [[-200, 0], [200, 0]], 'a-road'),
      road('ns', [[0, -200], [0, 200]], 'b-road'),
    ], [junction('r', 0, 0, { control: 'roundabout', roundaboutRadius: 20, islandRadius: 10 })]));
    const ring = g.links.filter((l) => l.ring);
    expect(ring).toHaveLength(4);
    for (const l of ring) {
      const mid = l.line[Math.floor(l.line.length / 2)];
      const next = l.line[Math.floor(l.line.length / 2) + 1];
      expect(cross(mid, sub(next, mid))).toBeLessThan(0); // clockwise around the centre
    }
    const ringNodes = g.nodes.filter((n) => n.control === 'roundabout');
    expect(ringNodes).toHaveLength(4);
    for (const n of ringNodes) {
      for (const l of n.in) expect(g.links[l].yields).toBe(!g.links[l].ring);
    }
    // Every arm can reach every other arm through the ring.
    const entry = linksOf(g, 'ew').find((l) => g.nodes[l.to].control === 'roundabout')!;
    expect(g.links[entry.id].paths.map((p) => g.links[g.paths[p].to].ring)).toEqual([true]);
  });

  it('signals group opposite approaches into phases', () => {
    const g = build(doc([
      road('ew', [[-200, 0], [200, 0]], 'a-road'),
      road('ns', [[0, -200], [0, 200]], 'b-road'),
    ], [junction('s', 0, 0, { control: 'signals' })]));
    const n = g.nodes.find((x) => x.junctionId === 's')!;
    expect(n.control).toBe('signals');
    expect(n.phases?.map((p) => p.length).sort()).toEqual([2, 2]);
  });
});

describe('simulation road graph – real map tiles', () => {
  const tiles: TileKey[] = [{ x: 8108, y: 5368 }, { x: 8109, y: 5368 }, { x: 8108, y: 5369 }, { x: 8109, y: 5369 }];
  const osmRoads = tiles.flatMap((t) => decodeTileRoads(fs.readFileSync(new URL(`./fixtures/tiles/14_${t.x}_${t.y}.pbf`, import.meta.url)), t));
  const bounds = tilesBounds(tiles);
  const origin: LngLat = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
  const t0 = performance.now();
  const g = buildRoadGraph({ origin, bounds, osmRoads, doc: { roads: [], junctions: [], osmEdits: [] } });
  const ms = performance.now() - t0;

  it('builds a connected network quickly', () => {
    expect(g.links.length).toBeGreaterThan(800);
    expect(ms).toBeLessThan(3000);
    // Most of the network is one strongly connected piece (you can drive from anywhere to anywhere).
    const reach = (start: number, forward: boolean) => {
      const seen = new Set([start]);
      const stack = [start];
      while (stack.length) {
        const l = stack.pop()!;
        const next = forward
          ? g.links[l].paths.map((p) => g.paths[p].to)
          : g.paths.filter((p) => p.to === l).map((p) => p.from);
        for (const m of next) if (!seen.has(m)) { seen.add(m); stack.push(m); }
      }
      return seen;
    };
    const main = g.links.find((l) => l.spec.roadClass === 'primary' && l.paths.length)!;
    const fwd = reach(main.id, true), back = reach(main.id, false);
    // Every road is reachable from the main network or leads back to it (dead-end
    // branches and roads running off the area edge do one or the other); only a
    // few roads joined to nothing in this area (e.g. private estates whose only
    // link is outside it) are neither.
    const cutOff = g.links.filter((l) => !fwd.has(l.id) && !back.has(l.id));
    expect(cutOff.length / g.links.length).toBeLessThan(0.08);
    // And nothing is a trap: every link that doesn't end at a road end has a way on.
    expect(g.links.filter((l) => g.nodes[l.to].control !== 'gateway' && !l.paths.length).length).toBeLessThanOrEqual(2);
  });

  it('joins neighbouring tiles seamlessly and leaves gateways only at road ends', () => {
    const [x0, y0, x1, y1] = g.bounds;
    const midX = (x0 + x1) / 2, midY = (y0 + y1) / 2;
    // No gateway sits on the inner tile seams.
    const onSeam = g.nodes.filter((n) => n.control === 'gateway' && (Math.abs(n.xy[0] - midX) < 0.5 || Math.abs(n.xy[1] - midY) < 0.5));
    expect(onSeam.length).toBe(0);
    expect(g.nodes.filter((n) => n.boundary).length).toBeGreaterThan(10);
  });

  it('respects one-way streets', () => {
    const oneway = osmRoads.filter((r) => Number(r.props.oneway) === 1 && r.props.class === 'primary');
    expect(oneway.length).toBeGreaterThan(0);
    for (const r of oneway) expect(g.links.filter((l) => l.spec.refId === r.id).every((l) => l.spec.oneway === 1)).toBe(true);
    // A one-way edge has exactly one link per edge.
    const byEdge = new Map<number, number>();
    for (const l of g.links) if (l.spec.oneway === 1 && l.edge >= 0) byEdge.set(l.edge, (byEdge.get(l.edge) ?? 0) + 1);
    expect([...byEdge.values()].every((n) => n === 1)).toBe(true);
  });

  it('drops real roads the user removed', () => {
    const victim = osmRoads.find((r) => r.props.class === 'secondary')!;
    const lines = victim.lines;
    const edited = buildRoadGraph({
      origin, bounds, osmRoads,
      doc: { roads: [], junctions: [], osmEdits: [{ osmId: Number(victim.id), attributes: { class: 'secondary' }, original: lines, remaining: [] }] },
    });
    expect(g.links.some((l) => l.spec.refId === victim.id)).toBe(true);
    expect(edited.links.some((l) => l.spec.refId === victim.id)).toBe(false);
  });

  it('connects a designed road drawn onto a real road', () => {
    const P = g.links.find((l) => l.spec.roadClass === 'secondary' && l.length > 120)!;
    const mid = P.line[Math.floor(P.line.length / 2)];
    const p2 = createLocalProjection(origin);
    const d: DesignDocument = {
      roads: [road2('new', [[mid[0] + 150, mid[1] + 150], mid], p2)],
      junctions: [{ ...junction('jt', 0, 0), position: p2.toLngLat(mid) }],
      osmEdits: [],
    };
    const gg = buildRoadGraph({ origin, bounds, osmRoads, doc: d });
    const jn = gg.nodes.find((n) => n.junctionId === 'jt')!;
    expect(jn.control).toBe('priority');
    const newIn = gg.links.find((l) => l.spec.refId === 'new' && l.to === jn.id)!;
    expect(newIn.paths.some((p) => gg.links[gg.paths[p].to].spec.source === 'osm')).toBe(true);
  });
});

function road2(id: string, pts: [number, number][], p: ReturnType<typeof createLocalProjection>): Road {
  return { id, controlPoints: pts.map((xy) => p.toLngLat(xy)), properties: { ...createRoadProperties('country', id), curved: false }, structures: [] };
}

describe('a dual carriageway tapering into a single road', () => {
  it('runs its carriageways in along the drawn taper, onto the single road’s lanes, never off the road surface', async () => {
    const { carriageways } = await import('../src/map/networkData');
    const { roadTapers } = await import('../src/core/network/roadBlend');
    const { roadGeometry } = await import('../src/core/network/roadGeometry');
    const { nearestOnLine } = await import('../src/core/geometry/polyline');
    const dual = road('d', [[-400, 0], [0, 0]], 'a-primary', { dual: true });
    const single = road('s', [[0, 0], [300, 0]], 'a-primary');
    const d = doc([dual, single]);
    const g = build(d);
    const ys = linksOf(g, 'd').map((l) => l.line);
    expect(ys).toHaveLength(2);
    const sWidth = single.properties.width;
    for (const line of ys) {
      // Near the joint: on the single road's lane for its direction (±width/4), not out at the dual's offset.
      const end = line.find((p) => Math.abs(p[0]) < 15)!;
      expect(Math.abs(Math.abs(end[1]) - sWidth / 4)).toBeLessThan(1.2);
      // Far from it: the dual's own carriageway offset.
      const far = line.find((p) => p[0] < -300)!;
      expect(Math.abs(far[1])).toBeGreaterThan(sWidth / 4 + 2);
    }
    // Every point of both carriageways lies on the surface as drawn.
    const tapers = roadTapers(d, new Map(d.roads.map((r) => { const gg = roadGeometry(r); return [r.id, { line: gg.line, length: gg.length }] as const; })));
    const drawn = carriageways(dual, tapers.get('d')).map((p) => ({ xy: p.line.map((q) => proj.toLocal(q)), half: p.width / 2 }));
    for (const line of ys) for (const p of line) {
      const off = Math.min(...drawn.map((c) => nearestOnLine(c.xy, p).offset - c.half));
      expect(off).toBeLessThan(0.3);
    }
  });
});
