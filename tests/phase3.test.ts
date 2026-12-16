import { describe, expect, it } from 'vitest';
import { createLocalProjection } from '../src/core/geometry/projection';
import { densify, offsetLine } from '../src/core/geometry/polyline';
import { roadGeometry } from '../src/core/network/roadGeometry';
import { mixColour, profileAt, roadTapers, tapersInto } from '../src/core/network/roadBlend';
import { allowedPlates, autoPlate, plateFor } from '../src/core/network/plates';
import { carriagewayWidth, createRoadProperties, migrateRoadType, reserveWidth } from '../src/core/roadPresets';
import { mapColour } from '../src/core/osmRoadClasses';
import type { DesignDocument, LngLat, Road } from '../src/core/types';
import { carriageways } from '../src/map/networkData';

const O: LngLat = [-1.9, 52.48];
const proj = createLocalProjection(O);
const ll = (x: number, y: number) => proj.toLngLat([x, y]);
const road = (id: string, pts: [number, number][], type: Parameters<typeof createRoadProperties>[0], dual?: boolean): Road => ({
  id, controlPoints: pts.map(([x, y]) => ll(x, y)), properties: { ...createRoadProperties(type, id, '', dual), curved: false }, structures: [],
});
const doc = (roads: Road[]): DesignDocument => ({ roads, junctions: [], osmEdits: [] } as unknown as DesignDocument);
const geoms = (roads: Road[]) => new Map(roads.map((r) => { const g = roadGeometry(r); return [r.id, { line: g.line, length: g.length }]; }));

describe('UK road-number plates', () => {
  it('follows the sign rules for each kind of number', () => {
    expect(autoPlate('M6', 'motorway')).toBe('motorway');
    expect(autoPlate('A38(M)', 'motorway')).toBe('motorway');
    expect(autoPlate('A38', 'trunk')).toBe('primary');
    expect(autoPlate('A4040', 'primary')).toBe('non-primary');
    expect(autoPlate('B4144', 'secondary')).toBe('non-primary');
    expect(allowedPlates('M6')).toEqual(['motorway']);
    expect(allowedPlates('B4144')).toEqual(['non-primary']);
    expect(allowedPlates('A38')).toEqual(expect.arrayContaining(['primary', 'non-primary']));
  });
  it('keeps a chosen plate only where it is allowed', () => {
    expect(plateFor({ plate: 'non-primary', ref: 'A38', roadClass: 'trunk' })).toBe('non-primary');
    expect(plateFor({ plate: 'primary', ref: 'B4144', roadClass: 'secondary' })).toBe('non-primary');
    expect(plateFor({ plate: 'primary', ref: 'M6', roadClass: 'motorway' })).toBe('motorway');
  });
});

describe('road types', () => {
  it('migrates old project road types', () => {
    expect(migrateRoadType('urban')).toBe('country');
    expect(migrateRoadType('rural')).toBe('b-road');
    expect(migrateRoadType('single-carriageway', 'trunk')).toBe('a-primary');
    expect(migrateRoadType('single-carriageway', 'primary')).toBe('a-road');
    expect(migrateRoadType('dual-carriageway', 'primary')).toBe('a-road');
    expect(migrateRoadType('motorway')).toBe('motorway');
  });
  it('gives single and dual A roads the same map colour', () => {
    expect(createRoadProperties('a-road', '', '', true).colour).toBe(createRoadProperties('a-road', '', '', false).colour);
    expect(createRoadProperties('b-road', '', '', true).colour).toBe(mapColour('secondary'));
  });
});

describe('geometry helpers', () => {
  it('offsets lines with per-vertex distances', () => {
    expect(offsetLine([[0, 0], [10, 0]], 2)).toEqual([[0, 2], [10, 2]]);
    const o = offsetLine([[0, 0], [10, 0]], [0, 4]);
    expect(o[0][1]).toBeCloseTo(0);
    expect(o[1][1]).toBeCloseTo(4);
  });
  it('densifies only within a range', () => {
    const d = densify([[0, 0], [100, 0]], 2, 10, 20);
    expect(d.points.length).toBeGreaterThan(5);
    expect(d.along.every((a, i) => i === 0 || a > d.along[i - 1])).toBe(true);
  });
});

describe('dual carriageways', () => {
  it('draws two one-way carriageways either side, keeping left', () => {
    const r = road('m', [[0, 0], [200, 0]], 'motorway', true);
    const cw = carriageways(r);
    expect(cw).toHaveLength(2);
    const off = (reserveWidth(r.properties) + carriagewayWidth(r.properties)) / 2;
    const [left, right] = cw.map((c) => c.line.map((p) => proj.toLocal(p)));
    expect(left[0][1]).toBeCloseTo(off, 1);
    expect(left[1][0]).toBeGreaterThan(left[0][0]); // with the drawing direction
    expect(right[0][1]).toBeCloseTo(-off, 1);
    expect(right[1][0]).toBeLessThan(right[0][0]); // against it
    expect(cw.every((c) => c.oneway)).toBe(true);
  });
});

describe('class blending along a route', () => {
  it('tapers the bigger road into the smaller one it continues into', () => {
    const m = road('m', [[0, 0], [300, 0]], 'motorway', true);
    const c = road('c', [[300, 0], [600, 0]], 'country');
    const t = roadTapers(doc([m, c]), geoms([m, c]));
    expect(t.get('m')?.end?.link.roadClass).toBe('minor');
    expect(t.get('m')?.start).toBeUndefined();
    expect(t.has('c')).toBe(false);
    expect(tapersInto({ width: 7.3, dual: false, reserve: 0, lanes: 1, roadClass: 'trunk', colour: '' }, { width: 7.3, dual: false, reserve: 0, lanes: 1, roadClass: 'secondary', colour: '' })).toBe(true);
  });
  it('converges a dual onto the single road and fades its colour', () => {
    const m = road('m', [[0, 0], [300, 0]], 'motorway', true);
    const c = road('c', [[300, 0], [600, 0]], 'country');
    const tapers = roadTapers(doc([m, c]), geoms([m, c])).get('m');
    const far = profileAt(m, 10, 300, tapers);
    const joint = profileAt(m, 300, 300, tapers);
    expect(far.mix).toBe(0);
    expect(far.cw[0].width).toBeCloseTo(carriagewayWidth(m.properties));
    expect(joint.cw[0].offset).toBeCloseTo(0);
    expect(joint.cw[0].width).toBeCloseTo(c.properties.width);
    expect(joint.mix).toBeCloseTo(1);
    // Drawn: both carriageways end on the centreline, in the country road's colour.
    const lines = carriageways(m, tapers);
    const atJoint = lines.filter((l) => l.fill).map((l) => l.line.map((p) => proj.toLocal(p)))
      .flatMap((pts) => [pts[0], pts[pts.length - 1]]).filter(([x]) => Math.abs(x - 300) < 0.5);
    expect(atJoint.length).toBeGreaterThanOrEqual(2);
    for (const [, y] of atJoint) expect(Math.abs(y)).toBeLessThan(0.3);
    const jointFills = lines.filter((l) => l.fill && l.line.some((p) => Math.abs(proj.toLocal(p)[0] - 300) < 0.5)).map((l) => l.fill);
    expect(jointFills.every((f) => f !== mapColour('motorway'))).toBe(true);
    // Away from the taper it's a plain motorway carriageway pair.
    expect(lines.filter((l) => !l.fill).length).toBe(2);
  });
  it('leaves roads alone that meet more than one other road', () => {
    const a = road('a', [[0, 0], [300, 0]], 'a-primary');
    const b = road('b', [[300, 0], [600, 0]], 'b-road');
    const x = road('x', [[300, 0], [300, 300]], 'country');
    expect(roadTapers(doc([a, b, x]), geoms([a, b, x])).size).toBe(0);
  });
  it('mixes colours', () => {
    expect(mixColour('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mixColour('#f0a25a', '#ffffff', 0)).toBe('#f0a25a');
  });
});
