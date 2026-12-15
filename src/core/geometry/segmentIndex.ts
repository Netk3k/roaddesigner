import type { XY } from './polyline';

/**
 * Grid index over the segments of some lines, for fast "how far is the
 * nearest line" queries within a search radius. Building is linear in the
 * number of segments; a query only looks at the cells around the point.
 */
export interface SegmentIndex {
  /** Distance to the nearest segment, or Infinity if none is within `maxDist`. */
  distance(p: XY, maxDist: number): number;
  /** Bounding box of all segments: [minX, minY, maxX, maxY] (empty index: Infinity box). */
  bbox: [number, number, number, number];
}

export function createSegmentIndex(lines: XY[][], cell = 25): SegmentIndex {
  const grid = new Map<string, number[]>();
  const segs: number[] = []; // ax, ay, bx, by
  const bbox: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const l of lines) {
    for (let i = 1; i < l.length; i++) {
      const a = l[i - 1], b = l[i];
      const id = segs.length / 4;
      segs.push(a[0], a[1], b[0], b[1]);
      const x0 = Math.floor(Math.min(a[0], b[0]) / cell), x1 = Math.floor(Math.max(a[0], b[0]) / cell);
      const y0 = Math.floor(Math.min(a[1], b[1]) / cell), y1 = Math.floor(Math.max(a[1], b[1]) / cell);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const k = `${x},${y}`;
        const list = grid.get(k);
        if (list) list.push(id); else grid.set(k, [id]);
      }
      bbox[0] = Math.min(bbox[0], a[0], b[0]); bbox[1] = Math.min(bbox[1], a[1], b[1]);
      bbox[2] = Math.max(bbox[2], a[0], b[0]); bbox[3] = Math.max(bbox[3], a[1], b[1]);
    }
  }
  return {
    bbox,
    distance(p, maxDist) {
      if (p[0] < bbox[0] - maxDist || p[0] > bbox[2] + maxDist || p[1] < bbox[1] - maxDist || p[1] > bbox[3] + maxDist) return Infinity;
      const x0 = Math.floor((p[0] - maxDist) / cell), x1 = Math.floor((p[0] + maxDist) / cell);
      const y0 = Math.floor((p[1] - maxDist) / cell), y1 = Math.floor((p[1] + maxDist) / cell);
      let best = Infinity;
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const list = grid.get(`${x},${y}`);
        if (!list) continue;
        for (const id of list) {
          const ax = segs[id * 4], ay = segs[id * 4 + 1], bx = segs[id * 4 + 2], by = segs[id * 4 + 3];
          const dx = bx - ax, dy = by - ay;
          const l2 = dx * dx + dy * dy || 1;
          const t = Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / l2));
          const d = Math.hypot(ax + dx * t - p[0], ay + dy * t - p[1]);
          if (d < best) best = d;
        }
      }
      return best <= maxDist ? best : Infinity;
    },
  };
}
