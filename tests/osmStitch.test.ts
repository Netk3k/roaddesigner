import { describe, expect, it } from 'vitest';
import { stitch } from '../src/map/osm';
import { lineNearest } from '../src/core/network/osmEdits';
import type { LngLat } from '../src/core/types';

const D = 0.0001; // about 7–11 m
const P = (x: number, y: number): LngLat => [-5 + x * D, 50 + y * D];

describe('stitching the pieces of a map feature', () => {
  it('joins pieces that meet end to end (tile edges, split ways)', () => {
    const out = stitch([[P(0, 0), P(5, 0)], [P(5, 0), P(10, 0)], [P(10, 0), P(15, 0)]]);
    expect(out).toHaveLength(1);
    expect(out[0]).toHaveLength(4);
  });

  it('does not join through a point where three ends meet: those are separate roads', () => {
    const out = stitch([[P(0, 0), P(5, 0)], [P(5, 0), P(10, 0)], [P(5, 0), P(5, 6)]]);
    expect(out).toHaveLength(3);
  });

  it('keeps unconnected pieces of the same feature apart', () => {
    const out = stitch([[P(0, 0), P(5, 0)], [P(0, 40), P(5, 40)]]);
    expect(out).toHaveLength(2);
  });
});

describe('the clicked line of a feature', () => {
  it('is the one nearest the click', () => {
    const lines = [[P(0, 0), P(10, 0)], [P(0, 40), P(10, 40)], [P(30, 0), P(30, 30)]];
    expect(lineNearest(lines, P(5, 38))).toBe(1);
    expect(lineNearest(lines, P(29, 10))).toBe(2);
    expect(lineNearest(lines, P(2, 1))).toBe(0);
    expect(lineNearest([], P(0, 0))).toBe(-1);
  });
});
