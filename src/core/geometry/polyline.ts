/**
 * Polyline operations in a local metric plane (see projection.ts). Distances
 * "along" a line are metres from its first vertex.
 */
export type XY = [number, number];
export type Interval = [number, number];

export const sub = (a: XY, b: XY): XY => [a[0] - b[0], a[1] - b[1]];
export const add = (a: XY, b: XY): XY => [a[0] + b[0], a[1] + b[1]];
export const scale = (a: XY, k: number): XY => [a[0] * k, a[1] * k];
export const dot = (a: XY, b: XY) => a[0] * b[0] + a[1] * b[1];
export const cross = (a: XY, b: XY) => a[0] * b[1] - a[1] * b[0];
export const len = (a: XY) => Math.hypot(a[0], a[1]);
export const dist = (a: XY, b: XY) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const norm = (a: XY): XY => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l];
};
/** Rotate 90° anticlockwise. */
export const perp = (a: XY): XY => [-a[1], a[0]];

export function cumulative(line: XY[]): number[] {
  const out = [0];
  for (let i = 1; i < line.length; i++) out.push(out[i - 1] + dist(line[i - 1], line[i]));
  return out;
}

export function lineLengthXY(line: XY[]): number {
  const c = cumulative(line);
  return c[c.length - 1] ?? 0;
}

/** Point and unit direction at a distance along the line (clamped). */
export function pointAt(line: XY[], d: number, cum = cumulative(line)): { point: XY; dir: XY; seg: number } {
  const total = cum[cum.length - 1];
  const t = Math.max(0, Math.min(total, d));
  let i = 1;
  while (i < line.length - 1 && cum[i] < t) i++;
  const a = line[i - 1], b = line[i];
  const segLen = cum[i] - cum[i - 1];
  const f = segLen > 0 ? (t - cum[i - 1]) / segLen : 0;
  return { point: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], dir: norm(sub(b, a)), seg: i - 1 };
}

export interface NearestResult {
  /** Distance along the line of the nearest point. */
  along: number;
  point: XY;
  /** Perpendicular distance from the query point. */
  offset: number;
  seg: number;
}

export function nearestOnLine(line: XY[], p: XY, cum = cumulative(line)): NearestResult {
  let best: NearestResult = { along: 0, point: line[0], offset: dist(line[0], p), seg: 0 };
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const ab = sub(b, a);
    const l2 = dot(ab, ab);
    const t = l2 > 0 ? Math.max(0, Math.min(1, dot(sub(p, a), ab) / l2)) : 0;
    const q: XY = [a[0] + ab[0] * t, a[1] + ab[1] * t];
    const o = dist(q, p);
    if (o < best.offset) best = { along: cum[i - 1] + Math.sqrt(l2) * t, point: q, offset: o, seg: i - 1 };
  }
  return best;
}

/** The part of a line between two distances (a < b). */
export function slice(line: XY[], a: number, b: number, cum = cumulative(line)): XY[] {
  const start = pointAt(line, a, cum);
  const end = pointAt(line, b, cum);
  const out: XY[] = [start.point];
  for (let i = 1; i < line.length - 1; i++) if (cum[i] > a && cum[i] < b) out.push(line[i]);
  out.push(end.point);
  return out;
}

export function mergeIntervals(intervals: Interval[]): Interval[] {
  const s = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Interval[] = [];
  for (const iv of s) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1] + 1e-9) last[1] = Math.max(last[1], iv[1]);
    else out.push([iv[0], iv[1]]);
  }
  return out;
}

/** Ranges of [0, total] not covered by `removed`, dropping slivers shorter than `minLength`. */
export function complement(removed: Interval[], total: number, minLength = 0.5): Interval[] {
  const keep: Interval[] = [];
  let cursor = 0;
  for (const [a, b] of mergeIntervals(removed)) {
    if (a - cursor >= minLength) keep.push([cursor, Math.min(a, total)]);
    cursor = Math.max(cursor, b);
  }
  if (total - cursor >= minLength) keep.push([cursor, total]);
  return keep;
}

/** Distance intervals of the line lying inside a circle. */
export function circleIntervals(line: XY[], centre: XY, r: number, cum = cumulative(line)): Interval[] {
  const out: Interval[] = [];
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const d = sub(b, a);
    const f = sub(a, centre);
    const A = dot(d, d);
    if (A === 0) continue;
    const B = 2 * dot(f, d);
    const C = dot(f, f) - r * r;
    const disc = B * B - 4 * A * C;
    if (disc < 0) continue;
    const sq = Math.sqrt(disc);
    const t0 = Math.max(0, (-B - sq) / (2 * A));
    const t1 = Math.min(1, (-B + sq) / (2 * A));
    if (t1 <= t0) continue;
    const segLen = Math.sqrt(A);
    out.push([cum[i - 1] + t0 * segLen, cum[i - 1] + t1 * segLen]);
  }
  return mergeIntervals(out);
}

export interface Crossing {
  alongA: number;
  alongB: number;
  point: XY;
  /** Angle between the lines at the crossing, radians (0..π/2). */
  angle: number;
}

/** Proper crossings between two polylines. */
export function crossings(a: XY[], b: XY[]): Crossing[] {
  const ca = cumulative(a), cb = cumulative(b);
  const out: Crossing[] = [];
  for (let i = 1; i < a.length; i++) {
    const p = a[i - 1], r = sub(a[i], p);
    for (let j = 1; j < b.length; j++) {
      const q = b[j - 1], s = sub(b[j], q);
      const rxs = cross(r, s);
      if (Math.abs(rxs) < 1e-12) continue;
      const qp = sub(q, p);
      const t = cross(qp, s) / rxs;
      const u = cross(qp, r) / rxs;
      if (t < 0 || t > 1 || u < 0 || u > 1) continue;
      const ang = Math.acos(Math.min(1, Math.abs(dot(norm(r), norm(s)))));
      out.push({ alongA: ca[i - 1] + t * len(r), alongB: cb[j - 1] + u * len(s), point: add(p, scale(r, t)), angle: ang });
    }
  }
  return out;
}

/** Ramer–Douglas–Peucker simplification. */
export function simplify(line: XY[], tolerance: number): XY[] {
  if (line.length <= 2) return line.slice();
  const keep = new Uint8Array(line.length);
  keep[0] = keep[line.length - 1] = 1;
  const stack: [number, number][] = [[0, line.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop()!;
    let maxD = 0, idx = -1;
    const a = line[s], b = line[e];
    const ab = sub(b, a);
    const l = len(ab);
    for (let i = s + 1; i < e; i++) {
      const d = l > 0 ? Math.abs(cross(ab, sub(line[i], a))) / l : dist(line[i], a);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tolerance && idx > 0) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return line.filter((_, i) => keep[i]);
}

/** Points of a circular arc from angle a0 to a1 (radians, a1 may be < a0). */
export function arc(centre: XY, r: number, a0: number, a1: number, maxStep = Math.PI / 24): XY[] {
  const n = Math.max(2, Math.ceil(Math.abs(a1 - a0) / maxStep) + 1);
  const out: XY[] = [];
  for (let i = 0; i < n; i++) {
    const a = a0 + ((a1 - a0) * i) / (n - 1);
    out.push([centre[0] + r * Math.cos(a), centre[1] + r * Math.sin(a)]);
  }
  return out;
}

export const angleOf = (v: XY) => Math.atan2(v[1], v[0]);

/**
 * Parallel line at a signed distance (positive = left of the direction of
 * travel), constant or per vertex. Joins are mitred (limited) and vertices
 * whose offset segment would run backwards (tight inside bends) are dropped,
 * so the result stays clean; `kept` lists the input vertex of each output one.
 */
export function offsetLineIdx(line: XY[], d: number | number[]): { points: XY[]; kept: number[] } {
  const at = (i: number) => (typeof d === 'number' ? d : d[i]);
  if (line.length < 2) return { points: line.slice(), kept: line.map((_, i) => i) };
  const segN: XY[] = [];
  for (let i = 1; i < line.length; i++) segN.push(perp(norm(sub(line[i], line[i - 1]))));
  const out: XY[] = [];
  for (let i = 0; i < line.length; i++) {
    const n1 = segN[Math.max(0, i - 1)], n2 = segN[Math.min(segN.length - 1, i)];
    let n = norm(add(n1, n2));
    let k = dot(n, n1);
    if (Math.abs(k) < 1e-6) { n = n2; k = 1; }
    out.push(add(line[i], scale(n, at(i) / Math.max(k, 1 / 3))));
  }
  // Drop vertices where the offset doubles back on itself.
  const points: XY[] = [out[0]];
  const kept = [0];
  for (let i = 1; i < out.length; i++) {
    const orig = sub(line[i], line[i - 1]);
    const seg = sub(out[i], points[points.length - 1]);
    if (i === out.length - 1 || dot(seg, orig) > 0) { points.push(out[i]); kept.push(i); }
  }
  return { points, kept };
}

export function offsetLine(line: XY[], d: number | number[]): XY[] {
  return offsetLineIdx(line, d).points;
}

/** The line with extra vertices so no segment is longer than `step` inside [from, to] (distances along it). */
export function densify(line: XY[], step: number, from = 0, to = Infinity, cum = cumulative(line)): { points: XY[]; along: number[] } {
  const points: XY[] = [line[0]];
  const along = [0];
  for (let i = 1; i < line.length; i++) {
    const a = cum[i - 1], b = cum[i];
    const lo = Math.max(a, from), hi = Math.min(b, to);
    if (hi > lo) {
      const n = Math.ceil((b - a) / step);
      for (let k = 1; k < n; k++) {
        const s = a + ((b - a) * k) / n;
        if (s <= lo - step || s >= hi + step) continue;
        const f = (s - a) / (b - a);
        points.push([line[i - 1][0] + (line[i][0] - line[i - 1][0]) * f, line[i - 1][1] + (line[i][1] - line[i - 1][1]) * f]);
        along.push(s);
      }
    }
    points.push(line[i]);
    along.push(b);
  }
  return { points, along };
}
