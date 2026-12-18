import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { cross, sub } from '../src/core/geometry/polyline';
import { createRoadProperties } from '../src/core/roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../src/core/types';
import { buildRoadGraph, linkLevel } from '../src/sim/network/build';
import { DeckIndex } from '../src/sim/network/decks';
import { junctionArms } from '../src/core/network/junctionGeometry';
import { reverseRoadInDocument } from '../src/core/network/roadOps';

const LEVEL_TOLERANCE = 9;
import { decodeTileRoads, tilesBounds, type TileKey } from '../src/sim/network/tiles';
import type { RoadGraph } from '../src/sim/network/types';

type P = [number, number];
const endDirOf = (l: P[]): P => sub(l[l.length - 1], l[l.length - 2]) as P;
const startDirOf = (l: P[]): P => sub(l[1], l[0]) as P;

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

  it('knows where the road beneath a bridge is covered by its deck (to hide vehicles passing under)', () => {
    const over = road('over', [[-200, 0], [200, 0]], 'a-road');
    over.structures = [{ id: 'b', kind: 'bridge', from: 170, to: 230 }];
    const decks = new DeckIndex(build(doc([over, road('under', [[0, -200], [0, 200]], 'country')])));
    // Beneath the deck, both carriageway halves and the edges.
    for (const y of [-4, -1, 0, 2, 4]) expect(decks.covers(0, y, 0)).toBe(true);
    // Clear of it on either side, and along the bridge road away from the bridge.
    for (const y of [-14, 14, 60]) expect(decks.covers(0, y, 0)).toBe(false);
    expect(decks.covers(-100, 0, 0)).toBe(false);
    // Nothing covers a vehicle on the deck itself.
    expect(decks.covers(0, 0, 1)).toBe(false);
    // An area with no bridges never covers anything.
    expect(new DeckIndex(build(doc([road('flat', [[-200, 0], [200, 0]], 'a-road')]))).covers(0, 0, 0)).toBe(false);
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
    // Each arm leaves the ring at one node and joins it at the next: 8 nodes, 8 ring links.
    expect(ring).toHaveLength(8);
    for (const l of ring) {
      const mid = l.line[Math.floor(l.line.length / 2)];
      const next = l.line[Math.floor(l.line.length / 2) + 1];
      expect(cross(mid, sub(next, mid))).toBeLessThan(0); // clockwise around the centre
    }
    const ringNodes = g.nodes.filter((n) => n.control === 'roundabout');
    expect(ringNodes).toHaveLength(8);
    for (const n of ringNodes) {
      for (const l of n.in) expect(g.links[l].yields).toBe(!g.links[l].ring);
    }
    // Every arm can reach every other arm through the ring.
    const entry = linksOf(g, 'ew').find((l) => g.nodes[l.to].control === 'roundabout')!;
    expect(g.links[entry.id].paths.map((p) => g.links[g.paths[p].to].ring)).toEqual([true]);
  });

  it('joining and leaving a roundabout are smooth left turns (no swing right first)', () => {
    for (const control of ['roundabout', 'mini-roundabout'] as const) {
      const g = build(doc([
        road('ew', [[-200, 0], [200, 0]], 'a-road'),
        road('ns', [[0, -200], [0, 200]], 'b-road'),
        // (A fifth arm at 45° on the full-size roundabout.)
        ...(control === 'roundabout' ? [road('ne', [[0, 0], [150, 150]], 'country')] : []),
      ], [junction('r', 0, 0, { control, roundaboutRadius: control === 'roundabout' ? 20 : 6, islandRadius: control === 'roundabout' ? 10 : 2 })]));
      let checked = 0;
      for (const p of g.paths) {
        const A = g.links[p.from], B = g.links[p.to];
        if (A.ring === B.ring) continue; // only joining and leaving
        // The way it heads at each step of the movement, from the lane it leaves to the lane it joins.
        const dirs = [endDirOf(A.line), ...p.line.slice(1).map((q, i) => sub(q, p.line[i])), startDirOf(B.line)].filter((d) => Math.hypot(...d) > 1e-6);
        for (let i = 1; i < dirs.length; i++) {
          const a = dirs[i - 1], b = dirs[i];
          const turn = Math.atan2(cross(a, b), a[0] * b[0] + a[1] * b[1]);
          expect(turn).toBeGreaterThan(-0.1); // never to the right (y is north: right is clockwise), beyond a few degrees
        }
        checked++;
      }
      expect(checked).toBeGreaterThanOrEqual(8);
      // Ring nodes stay in order: every ring link is a short arc, not most of the way round.
      for (const l of g.links) if (l.ring) expect(l.length).toBeLessThan(Math.PI * (control === 'roundabout' ? 15 : 4.5));
    }
  });

  it('a roundabout joins every road that runs across its circle, not only through its centre', () => {
    const roads = [
      road('ew', [[-200, 0], [200, 0]], 'a-road'),
      road('off', [[-200, 10], [200, 10]], 'b-road'), // across the circle, 10 m off-centre
      road('past', [[-200, 30], [200, 30]], 'country'), // outside it (radius 20)
    ];
    const j = junction('r', 0, 0, { control: 'roundabout', roundaboutRadius: 20, islandRadius: 10 });
    const arms = junctionArms(j, roads);
    expect(arms.map((a) => a.roadId).sort()).toEqual(['ew', 'ew', 'off', 'off']);
    // Its arms point to where it meets the circle (x = ±17.3, y = 10), not along the road.
    for (const a of arms.filter((x) => x.roadId === 'off')) {
      expect(Math.abs(a.dir[1] - 0.5)).toBeLessThan(0.05);
      expect(Math.abs(Math.abs(a.dir[0]) - 0.866)).toBeLessThan(0.05);
    }
    // As a priority junction only the road through the point joins.
    expect(junctionArms({ ...j, control: 'priority' }, roads).map((a) => a.roadId)).toEqual(['ew', 'ew']);

    const g = build(doc(roads, [j]));
    const ringNode = (n: number) => g.nodes[n].control === 'roundabout' && g.nodes[n].junctionId === 'r';
    const off = linksOf(g, 'off');
    expect(off.filter((l) => ringNode(l.to)).length).toBe(2); // both directions run in
    expect(off.filter((l) => ringNode(l.from)).length).toBe(2); // and out
    for (const l of off.filter((x) => ringNode(x.to))) {
      expect(l.yields).toBe(true);
      expect(l.paths.map((p) => g.links[g.paths[p].to].ring)).toEqual([true]);
    }
    for (const l of linksOf(g, 'past')) expect(ringNode(l.to) || ringNode(l.from)).toBe(false);
  });

  it('a reversed one-way road carries traffic the other way', () => {
    const d = doc([road('ow', [[-200, 0], [200, 0]], 'link')]);
    const east = linksOf(build(d), 'ow');
    expect(east).toHaveLength(1);
    expect(east[0].line[east[0].line.length - 1][0]).toBeGreaterThan(east[0].line[0][0]);
    const west = linksOf(build(reverseRoadInDocument(d, 'ow')), 'ow');
    expect(west).toHaveLength(1);
    expect(west[0].line[west[0].line.length - 1][0]).toBeLessThan(west[0].line[0][0]);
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
    const ls = linksOf(g, 'd');
    const ys = ls.map((l) => l.line);
    // Each carriageway's second lane ends part-way along the taper: two sections each way, two lanes then one.
    expect(ys).toHaveLength(4);
    expect(ls.map((l) => l.lanes).sort()).toEqual([1, 1, 2, 2]);
    const sWidth = single.properties.width;
    const nearJoint = ys.filter((line) => line.some((p) => Math.abs(p[0]) < 15));
    const farOut = ys.filter((line) => line.some((p) => p[0] < -300));
    expect(nearJoint).toHaveLength(2);
    expect(farOut).toHaveLength(2);
    for (const line of nearJoint) {
      // Near the joint: on the single road's lane for its direction (±width/4), not out at the dual's offset.
      const end = line.find((p) => Math.abs(p[0]) < 15)!;
      expect(Math.abs(Math.abs(end[1]) - sWidth / 4)).toBeLessThan(1.2);
    }
    for (const line of farOut) {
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

describe('simulation road graph – upgraded real roads', () => {
  const osm = (id: string, pts: [number, number][], props: Record<string, unknown>) => ({ id, props, lines: [pts.map(([x, y]) => ll(x, y))] });
  const main = osm('101', [[-200, 0], [-100, 0], [0, 0], [100, 0], [200, 0]], { class: 'secondary', name: 'Mill Lane' });
  const side = osm('102', [[0, 0], [0, -80], [0, -160]], { class: 'minor' });
  const onward = osm('103', [[200, 0], [400, -40]], { class: 'secondary' }); // bends away to the south
  const upgraded = (d: DesignDocument) => buildRoadGraph({ origin: O, bounds: BOUNDS, osmRoads: [main, side, onward], doc: d });

  it('an upgraded road replaces the real one and side roads stay joined', async () => {
    const { upgradeOsmLine } = await import('../src/core/network/upgradeRoad');
    const way = { osmId: 101, attributes: { class: 'secondary', name: 'Mill Lane' }, lines: main.lines };
    const before = upgraded(doc([]));
    expect(before.links.some((l) => l.spec.refId === '101')).toBe(true);
    const r = upgradeOsmLine(doc([]), way, 0, 'up');
    // Make it a dual carriageway: the side road still meets it.
    const d = { ...r.doc, roads: r.doc.roads.map((x) => ({ ...x, properties: { ...x.properties, lanes: 2 } })) };
    const g = upgraded(d);
    expect(g.links.some((l) => l.spec.refId === '101')).toBe(false);
    const ups = linksOf(g, 'up');
    expect(ups.length).toBeGreaterThanOrEqual(4); // cut at the side road, both directions
    const sideIn = g.links.find((l) => l.spec.refId === '102' && Math.hypot(...g.nodes[l.to].xy) < 15)!;
    expect(sideIn).toBeDefined();
    expect(connects(g, sideIn.id, 'up')).toBe(true);
    expect(ups.some((l) => connects(g, l.id, '102'))).toBe(true);
  });

  it('an upgraded road made dual: the side road is left in / left out, and the real road it ends on carries on', async () => {
    const { upgradeOsmLine } = await import('../src/core/network/upgradeRoad');
    const { updateRoadProperties } = await import('../src/core/roadPresets');
    const r = upgradeOsmLine(doc([]), { osmId: 101, attributes: { class: 'secondary' }, lines: main.lines }, 0, 'up');
    const d = { ...r.doc, roads: r.doc.roads.map((x) => ({ ...x, properties: updateRoadProperties(updateRoadProperties(x.properties, { roadType: 'a-primary' }), { dual: true }) })) };
    expect(d.roads[0].properties.dual && !d.roads[0].properties.curved).toBe(true);
    const g = upgraded(d);
    // No gap in the reserve at the side road: it joins one carriageway only, both ways.
    const sideIn = g.links.find((l) => l.spec.refId === '102' && Math.hypot(...g.nodes[l.to].xy) < 15)!;
    expect(g.links[sideIn.id].paths.map((p) => g.links[g.paths[p].to].spec.refId)).toEqual(['up']);
    // Where the dual road ends on the real road, both carriageways join it.
    const end = g.nodes.find((n) => Math.hypot(n.xy[0] - 200, n.xy[1]) < 3)!;
    const upIn = end.in.find((l) => g.links[l].spec.refId === 'up')!;
    const onIn = end.in.find((l) => g.links[l].spec.refId === '103')!;
    expect(connects(g, upIn, '103')).toBe(true);
    expect(connects(g, onIn, 'up')).toBe(true);
  });
});

describe('simulation road graph – overhead roundabouts', () => {
  const mway = road('m', [[-400, 0], [400, 0]], 'motorway', { dual: true });
  // Slip roads drawn onto the ring (ending just inside its edge) north and south.
  const north = road('n', [[0, 200], [0, 34]], 'country');
  const south = road('s', [[0, -200], [0, -34]], 'country');
  const rb = (overhead: boolean) => junction('rb', 0, 0, { control: 'roundabout', roundaboutRadius: 35, islandRadius: 25, overhead });

  it('joins only the roads that end at its ring; the road beneath passes under', () => {
    const arms = (overhead: boolean) => junctionArms(rb(overhead), [mway, north, south]).map((a) => a.roadId).sort();
    expect(arms(false)).toEqual(['m', 'm', 'n', 's']);
    expect(arms(true)).toEqual(['n', 's']);
  });

  it('its ring is a bridge, not connected to the motorway beneath', () => {
    const g = build(doc([mway, north, south], [rb(true)]));
    const ring = g.links.filter((l) => l.ring);
    expect(ring.length).toBe(4);
    expect(ring.every((l) => linkLevel(l, 0) === 1 && linkLevel(l, l.length) === 1)).toBe(true);
    // The motorway runs straight through underneath: no way between it and the ring.
    const m = linksOf(g, 'm');
    expect(m.length).toBe(2);
    expect(m.some((l) => l.paths.some((p) => g.links[g.paths[p].to].ring))).toBe(false);
    expect(ring.some((l) => l.paths.some((p) => g.links[g.paths[p].to].spec.refId === 'm'))).toBe(false);
    // The slip roads join the ring.
    const nIn = linksOf(g, 'n').find((l) => g.nodes[l.to].xy[1] > 0 && Math.hypot(...g.nodes[l.to].xy) < 40)!;
    expect(nIn.paths.every((p) => g.links[g.paths[p].to].ring)).toBe(true);
    expect(ring.some((l) => l.paths.some((p) => g.links[g.paths[p].to].spec.refId === 's'))).toBe(true);
    // On the ground the motorway would be cut and join the ring.
    const ground = build(doc([mway, north, south], [rb(false)]));
    expect(linksOf(ground, 'm').some((l) => l.paths.some((p) => ground.links[ground.paths[p].to].ring))).toBe(true);
  });
});
