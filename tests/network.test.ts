import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { circleIntervals, complement, crossings, simplify, type XY } from '../src/core/geometry/polyline';
import { haversine } from '../src/core/geometry/measure';
import { buildJunctionShapes, junctionArms, type JunctionArm } from '../src/core/network/junctionGeometry';
import { brushIntervals, createOsmEdit, removedIntervalsAlong, removeFromLines } from '../src/core/network/osmEdits';
import { roadGeometry } from '../src/core/network/roadGeometry';
import { addStructure, findCrossings, removeRoadIntervals, reverseRoadInDocument, structuresForCrossings } from '../src/core/network/roadOps';
import { routeAlongRoads } from '../src/core/network/networkPath';
import { parseRef, suggestRef } from '../src/core/network/roadNumbers';
import { createRoadProperties } from '../src/core/roadPresets';
import { roadFromOsm, roadTypeForOsm, upgradeOsmLine } from '../src/core/network/upgradeRoad';
import type { Junction, LngLat, Road } from '../src/core/types';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0] = 'country', curved = false): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id), curved }, structures: [],
});
const junction = (patch: Partial<Junction> = {}): Junction => ({
  id: 'j', name: '', position: O, control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
  islandRadius: 9, markings: true, osmArms: [], excludedArms: [], ...patch,
});

describe('polyline primitives', () => {
  it('finds circle intervals and complements', () => {
    const line: XY[] = [[0, 0], [100, 0]];
    expect(circleIntervals(line, [50, 0], 10)).toEqual([[40, 60]]);
    expect(complement([[40, 60]], 100)).toEqual([[0, 40], [60, 100]]);
  });
  it('finds crossings with angles', () => {
    const c = crossings([[0, 0], [100, 0]], [[50, -50], [50, 50]]);
    expect(c).toHaveLength(1);
    expect(c[0].alongA).toBeCloseTo(50);
    expect(c[0].angle).toBeCloseTo(Math.PI / 2);
  });
  it('simplifies freehand input', () => {
    const wobbly: XY[] = Array.from({ length: 200 }, (_, i) => [i, Math.sin(i * 7) * 0.2]);
    expect(simplify(wobbly, 1).length).toBe(2);
  });
});

describe('removing sections of designed roads', () => {
  it('splits a road around a removed section and keeps the shape', () => {
    const r = road('a', [[0, 0], [100, 0], [200, 0]]);
    const pieces = removeRoadIntervals(r, [[80, 120]]);
    expect(pieces).toHaveLength(2);
    expect(pieces[0].id).toBe('a');
    expect(pieces[1].id).not.toBe('a');
    expect(roadGeometry(pieces[0]).length).toBeCloseTo(80, 0);
    expect(roadGeometry(pieces[1]).length).toBeCloseTo(80, 0);
    expect(pieces[1].properties.name).toBe('a');
  });
  it('removing everything leaves nothing; removing an end trims it', () => {
    const r = road('a', [[0, 0], [100, 0]]);
    expect(removeRoadIntervals(r, [[0, 100]])).toEqual([]);
    const trimmed = removeRoadIntervals(r, [[70, 100]]);
    expect(trimmed).toHaveLength(1);
    expect(roadGeometry(trimmed[0]).length).toBeCloseTo(70, 0);
  });
  it('keeps curved roads passing through their remaining control points', () => {
    const r = road('c', [[0, 0], [60, 40], [120, 0], [180, 40], [240, 0]], 'country', true);
    const [first] = removeRoadIntervals(r, [[200, 400]]);
    const g = roadGeometry(first);
    for (const cp of r.controlPoints.slice(0, 2)) {
      expect(Math.min(...g.line.map((p) => haversine(p, cp)))).toBeLessThan(0.05);
    }
  });
  it('moves bridge spans with the piece they belong to', () => {
    let r = road('a', [[0, 0], [300, 0]]);
    r = addStructure(r, 'bridge', 200, 240);
    const pieces = removeRoadIntervals(r, [[50, 100]]);
    expect(pieces[0].structures).toEqual([]);
    expect(pieces[1].structures[0].from).toBeCloseTo(100);
    expect(pieces[1].structures[0].to).toBeCloseTo(140);
  });
});

describe('bridges over crossings', () => {
  it('creates a bridge span long enough to clear the crossed road', () => {
    const r = road('new', [[-200, 0], [200, 0]], 'a-road');
    const found = findCrossings(r, [{ id: 'x', line: [ll(0, -100), ll(0, 100)], width: 10, source: 'osm' }]);
    expect(found).toHaveLength(1);
    expect(found[0].along).toBeCloseTo(200, 0);
    const bridged = structuresForCrossings(r, found, 'bridge');
    const span = bridged.structures[0];
    expect(span.kind).toBe('bridge');
    expect(span.from).toBeLessThan(200 - 5);
    expect(span.to).toBeGreaterThan(200 + 5);
    expect(span.to - span.from).toBeLessThan(60);
  });
  it('ignores roads already separated and roads that only touch at an end', () => {
    const r = road('new', [[0, 0], [200, 0]]);
    expect(findCrossings(r, [{ id: 'x', line: [ll(0, -50), ll(0, 50)], width: 6, source: 'custom' }])).toHaveLength(0);
    expect(findCrossings(r, [{ id: 'y', line: [ll(100, -50), ll(100, 50)], width: 6, source: 'osm', separated: true }])).toHaveLength(0);
  });
});

describe('junction geometry', () => {
  const tJunction = [
    road('main', [[-100, 0], [100, 0]], 'a-road'),
    road('side', [[0, 0], [0, 80]], 'country'),
  ];

  it('derives arms: a through road gives two arms, a road ending gives one', () => {
    const arms = junctionArms(junction(), tJunction, proj);
    expect(arms.map((a) => a.id).sort()).toEqual(['main:b', 'main:f', 'side:f']);
  });

  it('joins a priority T plainly, like the base map: no kerb-return fillets', () => {
    const j = junction({ cornerRadius: 10 });
    const shapes = buildJunctionShapes(j, junctionArms(j, tJunction, proj));
    expect(shapes.arms).toHaveLength(3);
    expect(shapes.fills).toHaveLength(0);
    expect(shapes.kerbs).toHaveLength(0);
    expect(shapes.corners).toHaveLength(0);
    // signals join the same way
    const sig = buildJunctionShapes({ ...j, control: 'signals' }, junctionArms(j, tJunction, proj));
    expect(sig.fills.length + sig.kerbs.length).toBe(0);
  });

  it('builds a roundabout with ring and island, and no flares: the arms run straight into the ring', () => {
    const cross = [road('ns', [[0, -100], [0, 100]]), road('ew', [[-100, 0], [100, 0]])];
    const j = junction({ control: 'roundabout', roundaboutRadius: 20, islandRadius: 10, cornerRadius: 10 });
    const shapes = buildJunctionShapes(j, junctionArms(j, cross, proj));
    expect(shapes.arms).toHaveLength(4);
    expect(shapes.islands).toHaveLength(1);
    expect(shapes.fills).toHaveLength(1);
    expect(shapes.fills[0].onTop).toBe(true);
    expect(shapes.kerbs).toHaveLength(1);
    for (const p of shapes.kerbs[0]) expect(Math.hypot(...p)).toBeCloseTo(20, 1);
    expect(shapes.corners).toHaveLength(0);
  });

  it('includes captured real-world arms and lets arms be excluded', () => {
    const j = junction({ osmArms: [{ id: 'osm:1', osmId: 1, bearing: 180, width: 7, roadClass: 'secondary', length: 60 }] });
    const roads = [road('side', [[0, 0], [0, 80]])];
    expect(junctionArms(j, roads, proj).map((a) => a.id).sort()).toEqual(['osm:1', 'side:f']);
    expect(junctionArms({ ...j, excludedArms: ['osm:1'] }, roads, proj).map((a) => a.id)).toEqual(['side:f']);
  });

  it('puts give-way lines on minor approaches only (priority junction)', () => {
    const j = junction();
    const shapes = buildJunctionShapes(j, junctionArms(j, tJunction, proj));
    expect(shapes.markings).toHaveLength(1);
    expect(shapes.markings[0].kind).toBe('giveway');
    const signals = buildJunctionShapes({ ...j, control: 'signals' }, junctionArms(j, tJunction, proj));
    expect(signals.markings.filter((m) => m.kind === 'stop')).toHaveLength(3);
  });

  it('handles merges at shallow angles without exploding', () => {
    const arms: JunctionArm[] = [
      { id: 'a', dir: [1, 0], halfWidth: 7, length: 300, roadClass: 'motorway', colour: '#fff', label: '', osm: true, medianWidth: 0, inbound: true, outbound: true },
      { id: 'b', dir: [Math.cos(0.15), Math.sin(0.15)], halfWidth: 4, length: 200, roadClass: 'motorway', colour: '#fff', label: '', osm: false, medianWidth: 0, inbound: true, outbound: true },
      { id: 'c', dir: [-1, 0], halfWidth: 7, length: 300, roadClass: 'motorway', colour: '#fff', label: '', osm: true, medianWidth: 0, inbound: true, outbound: true },
    ];
    const shapes = buildJunctionShapes(junction({ cornerRadius: 30 }), arms);
    for (const f of shapes.fills) for (const p of f.ring) expect(Math.hypot(...p)).toBeLessThan(400);
  });
});

describe('real-world road edits', () => {
  const line: LngLat[] = [ll(0, 0), ll(100, 0), ll(200, 0)];
  it('removes a brushed section from an OSM way, keeping the rest', () => {
    const edit = createOsmEdit(42, { class: 'minor' }, [line]);
    const iv = brushIntervals(line, [ll(100, 3)], 10);
    expect(iv[0][0]).toBeCloseTo(100 - Math.sqrt(91), 1);
    const remaining = removeFromLines(edit.remaining, [iv]);
    expect(remaining).toHaveLength(2);
    expect(haversine(remaining[0][remaining[0].length - 1], ll(100 - Math.sqrt(91), 0))).toBeLessThan(0.05);
  });
});

describe('road numbers', () => {
  it('parses refs', () => {
    expect(parseRef('A4040')).toEqual({ prefix: 'A', digits: '4040' });
    expect(parseRef('M6')).toEqual({ prefix: 'M', digits: '6' });
    expect(parseRef('High Street')).toBeNull();
  });
  it('follows the local numbering zone and avoids numbers in use', () => {
    const nearby = [
      { ref: 'A38', roadClass: 'trunk' }, { ref: 'A4040', roadClass: 'primary' }, { ref: 'A4540', roadClass: 'primary' },
      { ref: 'B4144', roadClass: 'secondary' }, { ref: 'M6', roadClass: 'motorway' },
    ];
    const a = suggestRef('primary', nearby, [], 'seed1');
    expect(a).toMatch(/^A4\d{3}$/);
    expect(['A4040', 'A4540']).not.toContain(a);
    expect(suggestRef('secondary', nearby, [], 'seed1')).toMatch(/^B4\d{3}$/);
    expect(suggestRef('motorway', nearby, [], 'seed1')).toMatch(/^M\d$/);
    expect(suggestRef('minor', nearby, [], 'seed1')).toBe('');
    // deterministic for the same seed, avoids refs already used in the project
    expect(suggestRef('primary', nearby, [], 'seed1')).toBe(a);
    expect(suggestRef('primary', nearby, [a], 'seed1')).not.toBe(a);
    // With only B-roads around, a new A-road still takes the local zone digit.
    for (const seed of ['x', 'y', 'z']) expect(suggestRef('trunk', [{ ref: 'B5127', roadClass: 'secondary' }], [], seed)).toMatch(/^A5\d{3}$/);
  });

  it('opens a dual carriageway central reserve across a side road and puts the roundabout ring on top', () => {
    const arm = (id: string, dir: [number, number], medianWidth: number, roadId?: string): JunctionArm => ({
      id, dir, halfWidth: medianWidth ? 9 : 3.5, length: 100, roadClass: medianWidth ? 'trunk' : 'minor', colour: '#fff', label: '',
      osm: false, medianWidth, roadId, inbound: true, outbound: true,
    });
    const arms = [arm('d:f', [1, 0], 3, 'd'), arm('m:f', [0, 1], 0, 'm'), arm('d:b', [-1, 0], 3, 'd'), arm('m:b', [0, -1], 0, 'm')];
    const shapes = buildJunctionShapes(junction({}), arms);
    expect(shapes.medianGaps).toHaveLength(1);
    const gap = shapes.medianGaps[0].line;
    expect(gap[0][0]).toBeCloseTo(-6, 5); // minor half width + 2.5 m either side
    expect(gap[gap.length - 1][0]).toBeCloseTo(6, 5);
    const rb = buildJunctionShapes(junction({ control: 'roundabout' }), arms);
    expect(rb.fills.filter((f) => f.onTop)).toHaveLength(1);
    expect(rb.medianGaps).toHaveLength(0);
  });
});

describe('routeAlongRoads', () => {
  const o: LngLat = [-1.82, 52.56];
  const P = createLocalProjection(o);
  const ll = (x: number, y: number) => P.toLngLat([x, y]);
  it('follows a road across several ways and avoids side roads of another class', () => {
    const lines = [
      { id: 1, roadClass: 'primary', line: [ll(0, 0), ll(50, 0), ll(100, 0)] }, // shared node with way 3 at x=50
      { id: 2, roadClass: 'primary', line: [ll(100, 0), ll(200, -80), ll(300, 50)] },
      { id: 3, roadClass: 'minor', line: [ll(50, 0), ll(300, 50)] }, // shorter link of another class
      { id: 4, roadClass: 'primary', line: [ll(300, 50), ll(400, 50)] },
    ];
    const r = routeAlongRoads(lines, { point: ll(20, 2), id: 1 }, { point: ll(350, 48), id: 4 }, new Set(['primary']))!;
    expect(r.map((g) => g.id)).toEqual([1, 2, 4]);
    const [x0] = P.toLocal(r[0].points[0]);
    const [x1] = P.toLocal(r[2].points[r[2].points.length - 1]);
    expect(x0).toBeCloseTo(20, 1);
    expect(x1).toBeCloseTo(350, 1);
    // Without the class restriction the shorter minor road is used.
    expect(routeAlongRoads(lines, { point: ll(60, 0), id: 1 }, { point: ll(350, 48), id: 4 })!.map((g) => g.id)).toContain(3);
  });
  it('returns null when the ends are not connected', () => {
    const lines = [
      { id: 1, roadClass: 'primary', line: [ll(0, 0), ll(100, 0)] },
      { id: 2, roadClass: 'primary', line: [ll(0, 50), ll(100, 50)] },
    ];
    expect(routeAlongRoads(lines, { point: ll(10, 0), id: 1 }, { point: ll(10, 50), id: 2 })).toBeNull();
  });
});

describe('removedIntervalsAlong', () => {
  it('finds the part of a merged label line lying on a removed section of a real road', () => {
    const way = [ll(0, 0), ll(100, 0)];
    const edit = createOsmEdit(1, { class: 'primary' }, [way]);
    const cut = { ...edit, remaining: removeFromLines([way], [[[40, 60]]]) };
    // Label runs along this way and continues along the next one.
    const label = [ll(0, 0), ll(100, 0), ll(200, 0)];
    const iv = removedIntervalsAlong(label, [cut]);
    expect(iv).toHaveLength(1);
    expect(iv[0][0]).toBeGreaterThan(38);
    expect(iv[0][1]).toBeLessThan(62);
    expect(removedIntervalsAlong(label, [edit])).toEqual([]);
  });
});

describe('shallow-angle connections (merges)', () => {
  it('draws no kerb-return spike between roads meeting at a narrow angle', () => {
    const main = road('main', [[-100, 0], [100, 0]]);
    const a = (15 * Math.PI) / 180;
    const slip = road('slip', [[0, 0], [100 * Math.cos(a), 100 * Math.sin(a)]]);
    const j = junction({ cornerRadius: 12 });
    const shapes = buildJunctionShapes(j, junctionArms(j, [main, slip], proj));
    expect(shapes.fills).toHaveLength(0);
    expect(shapes.kerbs).toHaveLength(0);
  });
});

describe('one-way roads: reversing and link roads', () => {
  it('a one-way link road joins like a slip road (one lane, one way, merges)', () => {
    const p = createRoadProperties('link');
    expect(p.oneway).toBe(true);
    expect(p.ramp).toBe(true);
    expect(p.dual).toBe(false);
    expect(p.lanes).toBe(1);
    expect(p.speedLimit).toBe(40);
  });

  it('reversing a road turns it round, keeps its bridges in place and keeps junction rules on the same arm', () => {
    const r = addStructure(road('ow', [[0, 0], [200, 0]], 'link'), 'bridge', 40, 70);
    const j = junction({
      position: ll(200, 0), bannedTurns: ['ow:b>x:f'], excludedArms: ['ow:f'],
      signals: { phasing: 'each', green: { 'ow:b': 25 }, allRed: 2 },
    });
    const other = junction({ id: 'k', position: ll(-500, 0), bannedTurns: ['p:f>q:b'] });
    const doc = { roads: [r], junctions: [j, other], osmEdits: [] };
    const next = reverseRoadInDocument(doc, 'ow');
    const rr = next.roads[0];
    expect(rr.controlPoints).toEqual(r.controlPoints.slice().reverse());
    // The bridge is still 40–70 m from the original start: 130–160 m from the new one.
    expect(rr.structures[0].from).toBeCloseTo(130, 1);
    expect(rr.structures[0].to).toBeCloseTo(160, 1);
    // The arm that was "back" is now "forward".
    expect(next.junctions[0].bannedTurns).toEqual(['ow:f>x:f']);
    expect(next.junctions[0].excludedArms).toEqual(['ow:b']);
    expect(next.junctions[0].signals!.green).toEqual({ 'ow:f': 25 });
    expect(next.junctions[1]).toBe(other); // untouched
    // Twice is back where it started.
    const again = reverseRoadInDocument(next, 'ow');
    expect(again.roads[0].controlPoints).toEqual(r.controlPoints);
    expect(again.junctions[0]).toEqual(j);
  });
});

describe('upgrading real roads', () => {
  const p = createLocalProjection([-1.9, 52.48]);
  const line: LngLat[] = [[0, 0], [50, 0.2], [100, 0], [150, 10]].map((xy) => p.toLngLat(xy as XY));
  const other: LngLat[] = [[0, 300], [100, 300]].map((xy) => p.toLngLat(xy as XY));

  it('picks the road type from the real road class', () => {
    expect(roadTypeForOsm({ class: 'motorway' })).toBe('motorway');
    expect(roadTypeForOsm({ class: 'motorway', ramp: 1 })).toBe('slip');
    expect(roadTypeForOsm({ class: 'primary', ramp: 1 })).toBe('link');
    expect(roadTypeForOsm({ class: 'trunk' })).toBe('a-primary');
    expect(roadTypeForOsm({ class: 'secondary' })).toBe('b-road');
    expect(roadTypeForOsm({ class: 'minor' })).toBe('country');
  });

  it('follows the real road: course, class, name, number', () => {
    const r = roadFromOsm(7, { class: 'primary', name: 'High St', ref: 'A4540' }, line, 'r1');
    expect(r.upgradedFrom).toBe(7);
    expect(r.properties.roadClass).toBe('primary');
    expect(r.properties.name).toBe('High St');
    expect(r.properties.ref).toBe('A4540');
    expect(r.properties.curved).toBe(false);
    expect(r.properties.oneway).toBe(false);
    // Near-straight wobble is simplified away; the ends stay put.
    expect(r.controlPoints.length).toBe(3);
    expect(haversine(r.controlPoints[0], line[0])).toBeLessThan(0.01);
    expect(haversine(r.controlPoints[2], line[3])).toBeLessThan(0.01);
  });

  it('one carriageway of a real dual road becomes a one-way road with half the dual lanes', () => {
    const r = roadFromOsm(8, { class: 'trunk', oneway: 1 }, line);
    expect(r.properties.oneway).toBe(true);
    expect(r.properties.lanes).toBe(2);
    const back = roadFromOsm(9, { class: 'minor', oneway: -1 }, line);
    expect(back.properties.oneway).toBe(true);
    expect(haversine(back.controlPoints[0], line[3])).toBeLessThan(0.01);
  });

  it('a real bridge keeps its bridge', () => {
    const r = roadFromOsm(10, { class: 'secondary', brunnel: 'bridge' }, line);
    expect(r.structures).toHaveLength(1);
    expect(r.structures[0].kind).toBe('bridge');
    expect(r.structures[0].from).toBe(0);
    expect(r.structures[0].to).toBeGreaterThan(150);
  });

  it('hides only the upgraded line of the real road', () => {
    const empty = { roads: [], junctions: [], osmEdits: [] };
    const way = { osmId: 11, attributes: { class: 'secondary' }, lines: [line, other] };
    const { doc, id } = upgradeOsmLine(empty, way, 0, 'up');
    expect(id).toBe('up');
    expect(doc.roads.map((r) => r.id)).toEqual(['up']);
    expect(doc.osmEdits).toHaveLength(1);
    expect(doc.osmEdits[0].original).toEqual([line, other]);
    expect(doc.osmEdits[0].remaining).toEqual([other]);
    // Upgrading the other line too leaves nothing of the real road.
    const again = upgradeOsmLine(doc, { ...way, lines: doc.osmEdits[0].remaining }, 0, 'up2');
    expect(again.doc.roads).toHaveLength(2);
    expect(again.doc.osmEdits[0].remaining).toEqual([]);
    expect(again.doc.osmEdits[0].original).toEqual([line, other]);
  });
});
