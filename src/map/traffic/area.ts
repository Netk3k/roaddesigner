import type { LonLatBox } from '../../sim/protocol';

/**
 * A w × h box centred as near the view centre as it can be while still
 * covering the events (nearest first, as many as fit), each at least a
 * sixth of the box in from its edges: zooming or panning out wider than the
 * simulated area can be must not leave an event outside it.
 */
export function keepInside(centre: [number, number], w: number, h: number, points: [number, number][]): LonLatBox {
  const mx = w / 6, my = h / 6;
  let x0 = centre[0] - w / 2, y0 = centre[1] - h / 2;
  // The range of lower-left corners that still covers every point taken so far.
  let lo: [number, number] = [-Infinity, -Infinity], hi: [number, number] = [Infinity, Infinity];
  const d = (p: [number, number]) => Math.hypot(p[0] - centre[0], p[1] - centre[1]);
  for (const [x, y] of [...points].sort((a, b) => d(a) - d(b))) {
    const nlo: [number, number] = [Math.max(lo[0], x - w + mx), Math.max(lo[1], y - h + my)];
    const nhi: [number, number] = [Math.min(hi[0], x - mx), Math.min(hi[1], y - my)];
    if (nlo[0] > nhi[0] || nlo[1] > nhi[1]) continue;
    lo = nlo; hi = nhi;
  }
  x0 = Math.min(hi[0], Math.max(lo[0], x0));
  y0 = Math.min(hi[1], Math.max(lo[1], y0));
  return [x0, y0, x0 + w, y0 + h];
}
