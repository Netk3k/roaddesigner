import type { LngLat } from '../types';
import { createLocalProjection } from './projection';

type XY = [number, number];

/**
 * Centreline geometry for a road. Straight roads use the control points
 * directly; curved roads use a centripetal Catmull–Rom spline that passes
 * through every control point (no cusps or self-intersections between points),
 * evaluated in local metres so the curve is true to ground distances.
 */
export function roadCentreline(controlPoints: LngLat[], curved: boolean, maxSpacing = 4): LngLat[] {
  if (!curved || controlPoints.length < 3) return controlPoints.map((p) => [p[0], p[1]] as LngLat);
  const proj = createLocalProjection(controlPoints[0]);
  const pts = controlPoints.map(proj.toLocal);
  return catmullRom(pts, maxSpacing).map(proj.toLngLat);
}

export function catmullRom(pts: XY[], maxSpacing: number): XY[] {
  const n = pts.length;
  if (n < 3) return pts.slice();
  // Reflect end points so the curve reaches the first and last control points.
  const ext: XY[] = [reflect(pts[1], pts[0]), ...pts, reflect(pts[n - 2], pts[n - 1])];
  const out: XY[] = [pts[0]];
  for (let i = 1; i < ext.length - 2; i++) {
    const p0 = ext[i - 1], p1 = ext[i], p2 = ext[i + 1], p3 = ext[i + 2];
    const segLen = dist(p1, p2);
    if (segLen === 0) continue;
    const steps = Math.min(128, Math.max(6, Math.ceil(segLen / maxSpacing)));
    for (let s = 1; s <= steps; s++) out.push(centripetal(p0, p1, p2, p3, s / steps));
  }
  return out;
}

function reflect(p: XY, about: XY): XY {
  return [2 * about[0] - p[0], 2 * about[1] - p[1]];
}

function dist(a: XY, b: XY): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** Barry–Goldman pyramidal evaluation with alpha = 0.5 (centripetal). */
function centripetal(p0: XY, p1: XY, p2: XY, p3: XY, u: number): XY {
  const knot = (a: XY, b: XY) => Math.max(Math.sqrt(dist(a, b)), 1e-6);
  const t0 = 0;
  const t1 = t0 + knot(p0, p1);
  const t2 = t1 + knot(p1, p2);
  const t3 = t2 + knot(p2, p3);
  const t = t1 + (t2 - t1) * u;
  const lerp = (a: XY, b: XY, ta: number, tb: number): XY => {
    const w = (t - ta) / (tb - ta);
    return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w];
  };
  const a1 = lerp(p0, p1, t0, t1);
  const a2 = lerp(p1, p2, t1, t2);
  const a3 = lerp(p2, p3, t2, t3);
  const b1 = lerp(a1, a2, t0, t2);
  const b2 = lerp(a2, a3, t1, t3);
  return lerp(b1, b2, t1, t2);
}
