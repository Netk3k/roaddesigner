import { describe, expect, it } from 'vitest';
import { roadCentreline } from '../src/core/geometry/curve';
import { haversine, lineLength } from '../src/core/geometry/measure';
import { createLocalProjection } from '../src/core/geometry/projection';
import { commit, createHistory, redo, undo } from '../src/core/history';
import { ROAD_TYPE_ORDER, createRoadProperties, deriveWidth, updateRoadProperties } from '../src/core/roadPresets';
import type { LngLat } from '../src/core/types';

describe('road presets', () => {
  it('provides the road types (the seven required plus a one-way link road)', () => {
    expect(ROAD_TYPE_ORDER.slice().sort()).toEqual(
      ['a-primary', 'a-road', 'b-road', 'country', 'link', 'motorway', 'service', 'slip'].sort(),
    );
  });

  it('derives width from lanes, shoulders and central reserve', () => {
    const m = createRoadProperties('motorway');
    expect(m.width).toBeCloseTo(6 * 3.65 + 6.6 + 3.0, 6); // ≈ 31.5 m, both carriageways
    expect(deriveWidth({ lanes: 2, laneWidth: 3.5, shoulderWidth: 1, medianWidth: 0, dual: false })).toBe(8);
    // The reserve only counts on a dual carriageway.
    expect(deriveWidth({ lanes: 2, laneWidth: 3.5, shoulderWidth: 1, medianWidth: 3, dual: false })).toBe(8);
    expect(deriveWidth({ lanes: 2, laneWidth: 3.5, shoulderWidth: 1, medianWidth: 3, dual: true })).toBe(11);
  });

  it('recomputes width when lanes change, unless width is manual', () => {
    const p = createRoadProperties('a-road');
    const wider = updateRoadProperties(p, { lanes: 3 });
    expect(wider.width).toBeCloseTo(p.width + p.laneWidth, 6);
    const manual = updateRoadProperties(p, { width: 12 });
    expect(manual.widthMode).toBe('manual');
    expect(updateRoadProperties(manual, { lanes: 4 }).width).toBe(12);
    expect(updateRoadProperties(manual, { widthMode: 'auto' }).width).toBe(deriveWidth(manual));
  });

  it('applies the new preset when the road type changes but keeps the name', () => {
    const p = { ...createRoadProperties('country'), name: 'High Street' };
    const m = updateRoadProperties(p, { roadType: 'motorway' });
    expect(m.name).toBe('High Street');
    expect(m.lanes).toBe(6);
    expect(m.roadType).toBe('motorway');
  });
});

describe('geometry', () => {
  it('local projection round-trips and is metric', () => {
    const proj = createLocalProjection([-2.24, 53.48]);
    const p: LngLat = [-2.23, 53.485];
    const back = proj.toLngLat(proj.toLocal(p));
    expect(back[0]).toBeCloseTo(p[0], 10);
    expect(back[1]).toBeCloseTo(p[1], 10);
    const [x, y] = proj.toLocal(p);
    expect(Math.hypot(x, y)).toBeCloseTo(haversine([-2.24, 53.48], p), -1); // within ~5 m over ~900 m
  });

  it('curved centreline passes through every control point', () => {
    const cps: LngLat[] = [[-0.13, 51.5], [-0.128, 51.502], [-0.125, 51.5015], [-0.122, 51.503]];
    const line = roadCentreline(cps, true);
    expect(line.length).toBeGreaterThan(cps.length * 4);
    for (const cp of cps) {
      const nearest = Math.min(...line.map((p) => haversine(p, cp)));
      expect(nearest).toBeLessThan(0.01);
    }
    // A smooth curve is longer than the chord path but not wildly so.
    expect(lineLength(line)).toBeGreaterThanOrEqual(lineLength(cps));
    expect(lineLength(line)).toBeLessThan(lineLength(cps) * 1.1);
  });

  it('straight roads keep their control points', () => {
    const cps: LngLat[] = [[0, 0], [0.001, 0.001], [0.002, 0]];
    expect(roadCentreline(cps, false)).toEqual(cps);
  });

  it('haversine is accurate for 1° of latitude', () => {
    expect(haversine([0, 0], [0, 1])).toBeCloseTo(111195, -1);
  });
});

describe('history', () => {
  it('undoes and redoes', () => {
    let h = createHistory({ n: 0 });
    h = commit(h, { n: 1 });
    h = commit(h, { n: 2 });
    h = undo(h);
    expect(h.present.n).toBe(1);
    h = redo(h);
    expect(h.present.n).toBe(2);
    h = undo(undo(h));
    expect(h.present.n).toBe(0);
    expect(undo(h)).toBe(h);
  });

  it('coalesces rapid edits with the same key into one step', () => {
    let h = createHistory({ s: '' });
    h = commit(h, { s: 'a' }, 'name', 1000);
    h = commit(h, { s: 'ab' }, 'name', 1200);
    h = commit(h, { s: 'abc' }, 'name', 1400);
    expect(h.past.length).toBe(1);
    expect(undo(h).present.s).toBe('');
    h = commit(h, { s: 'abcd' }, 'name', 9000); // after the window → new step
    expect(h.past.length).toBe(2);
  });

  it('clears redo stack on a new edit', () => {
    let h = createHistory(0);
    h = commit(h, 1);
    h = undo(h);
    h = commit(h, 2);
    expect(h.future).toEqual([]);
  });
});
