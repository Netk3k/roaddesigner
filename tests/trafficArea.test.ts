import { describe, expect, it } from 'vitest';
import { keepInside } from '../src/map/traffic/area';

const inside = (b: number[], p: number[], m = 0) => p[0] >= b[0] + m && p[0] <= b[2] - m && p[1] >= b[1] + m && p[1] <= b[3] - m;

describe('the simulated area keeps events inside it', () => {
  it('follows the view centre when there are no events, or they are already well inside', () => {
    expect(keepInside([0, 0], 6, 6, [])).toEqual([-3, -3, 3, 3]);
    expect(keepInside([0, 0], 6, 6, [[1, -1]])).toEqual([-3, -3, 3, 3]);
  });

  it('shifts (keeping its size) as little as it must to cover an event the view centre has moved away from', () => {
    const b = keepInside([0, 0], 6, 6, [[5, 1]]);
    expect(b[2] - b[0]).toBeCloseTo(6);
    expect(inside(b, [5, 1], 1)).toBe(true);
    expect(b[0]).toBeCloseTo(5 + 1 - 6);
    expect(b[1]).toBeCloseTo(-3);
  });

  it('covers as many events as fit, nearest the centre first', () => {
    const b = keepInside([0, 0], 6, 6, [[4, 0], [-30, 0], [5, 2]]);
    expect(inside(b, [4, 0], 1) && inside(b, [5, 2], 1)).toBe(true);
    expect(inside(b, [-30, 0])).toBe(false);
  });
});
