import type { LngLat } from '../types';
import type { XY } from './polyline';

/** Web-Mercator tile maths and clipping of tile geometry, shared by the map and the traffic worker. */

export function lngLatToTile(p: LngLat, z = 14): [number, number] {
  const n = 2 ** z;
  const lat = (p[1] * Math.PI) / 180;
  return [Math.floor(((p[0] + 180) / 360) * n), Math.floor(((1 - Math.asinh(Math.tan(lat)) / Math.PI) / 2) * n)];
}

export function tileToLngLat(tx: number, ty: number, px: number, py: number, extent: number, z = 14): LngLat {
  const n = 2 ** z;
  const x = (tx + px / extent) / n;
  const y = (ty + py / extent) / n;
  return [x * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI];
}

/** Liang–Barsky clip of a segment to [0,E]². */
function clipSegment(a: XY, b: XY, E: number): [XY, XY] | null {
  let t0 = 0, t1 = 1;
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const checks: [number, number][] = [[-dx, a[0]], [dx, E - a[0]], [-dy, a[1]], [dy, E - a[1]]];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
      else { if (r < t0) return null; if (r < t1) t1 = r; }
    }
  }
  return [[a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy]];
}

export function clipLine(line: XY[], E: number): XY[][] {
  const out: XY[][] = [];
  let cur: XY[] | null = null;
  for (let i = 1; i < line.length; i++) {
    const c = clipSegment(line[i - 1], line[i], E);
    if (!c) { cur = null; continue; }
    const [p, q] = c;
    if (cur && cur[cur.length - 1][0] === p[0] && cur[cur.length - 1][1] === p[1]) cur.push(q);
    else { cur = [p, q]; out.push(cur); }
  }
  return out;
}
