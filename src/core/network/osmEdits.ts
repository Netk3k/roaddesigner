import { createLocalProjection } from '../geometry/projection';
import { circleIntervals, complement, cumulative, mergeIntervals, nearestOnLine, slice, type Interval, type XY } from '../geometry/polyline';
import type { DesignDocument, LngLat, OsmRoadAttributes, OsmRoadEdit } from '../types';
import { createSegmentIndex } from '../geometry/segmentIndex';

export function createOsmEdit(osmId: number, attributes: OsmRoadAttributes, lines: LngLat[][]): OsmRoadEdit {
  const clean = lines.filter((l) => l.length >= 2);
  return { osmId, attributes, original: clean, remaining: clean };
}

/** Remove distance intervals from each remaining line of a real-world road. */
export function removeFromLines(lines: LngLat[][], intervalsPerLine: Interval[][], minPiece = 1): LngLat[][] {
  const out: LngLat[][] = [];
  lines.forEach((line, i) => {
    const iv = intervalsPerLine[i] ?? [];
    if (!iv.length) {
      out.push(line);
      return;
    }
    const proj = createLocalProjection(line[0]);
    const xy = line.map(proj.toLocal);
    const cum = cumulative(xy);
    for (const [a, b] of complement(iv, cum[cum.length - 1], minPiece)) out.push(slice(xy, a, b, cum).map(proj.toLngLat));
  });
  return out;
}

/** Intervals of each line covered by a brush stroke (circles of radius r). */
export function brushIntervals(line: LngLat[], centres: LngLat[], radius: number): Interval[] {
  const proj = createLocalProjection(line[0]);
  const xy: XY[] = line.map(proj.toLocal);
  const cum = cumulative(xy);
  return mergeIntervals(centres.flatMap((c) => circleIntervals(xy, proj.toLocal(c), radius, cum)));
}

/** Insert or replace an edit for one OSM way. */
/**
 * Index of the line nearest a point. The map data merges separate roads of
 * the same kind into one feature (one id, many lines), so "this road" is
 * the line that was clicked, not every line with its id.
 */
export function lineNearest(lines: LngLat[][], at: LngLat): number {
  if (!lines.length) return -1;
  const proj = createLocalProjection(at);
  let best = -1, bestD = Infinity;
  lines.forEach((l, i) => {
    if (l.length < 2) return;
    const d = nearestOnLine(l.map(proj.toLocal), [0, 0]).offset;
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

export function upsertOsmEdit(doc: DesignDocument, edit: OsmRoadEdit): DesignDocument {
  const others = doc.osmEdits.filter((e) => e.osmId !== edit.osmId);
  return { ...doc, osmEdits: [...others, edit] };
}

export function restoreOsmRoad(doc: DesignDocument, osmId: number): DesignDocument {
  return { ...doc, osmEdits: doc.osmEdits.filter((e) => e.osmId !== osmId) };
}

export const hiddenOsmIds = (doc: DesignDocument) => doc.osmEdits.map((e) => e.osmId);

/**
 * Parts of a line (e.g. a real road's name label, which the map data merges
 * across several OSM ways) that run along removed parts of edited real roads.
 */
export function removedIntervalsAlong(
  line: LngLat[],
  edits: Pick<OsmRoadEdit, 'original' | 'remaining'>[],
  step = 2,
  /** A sample is removed when within `near` m of an edited road and over `far` m from what is left of it. */
  { near = 1, far = 1.5 }: { near?: number; far?: number } = {},
): Interval[] {
  if (line.length < 2 || !edits.length) return [];
  const proj = createLocalProjection(line[0]);
  const xy: XY[] = line.map(proj.toLocal);
  const cum = cumulative(xy);
  const total = cum[cum.length - 1];
  // Spatial indexes, so each sample only measures against nearby segments.
  const local = edits.map((e) => ({
    original: createSegmentIndex(e.original.map((l) => l.map(proj.toLocal))),
    remaining: createSegmentIndex(e.remaining.map((l) => l.map(proj.toLocal))),
  }));
  const out: Interval[] = [];
  let open: number | null = null;
  const n = Math.max(1, Math.ceil(total / step));
  let seg = 1;
  for (let i = 0; i <= n; i++) {
    const d = (i / n) * total;
    // Walk forward along the line instead of searching it from the start each time.
    while (seg < xy.length - 1 && cum[seg] < d) seg++;
    const a = xy[seg - 1], b = xy[seg];
    const sl = cum[seg] - cum[seg - 1];
    const f = sl > 0 ? (d - cum[seg - 1]) / sl : 0;
    const p: XY = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    const removed = local.some((e) => e.original.distance(p, near) < near && e.remaining.distance(p, far) === Infinity);
    if (removed && open === null) open = Math.max(0, d - total / n / 2);
    if (!removed && open !== null) { out.push([open, Math.min(total, d - total / n / 2)]); open = null; }
  }
  if (open !== null) out.push([open, total]);
  return out.filter(([x, y]) => y - x > 0.5);
}

export function distToLines(p: XY, lines: XY[][]): number {
  let best = Infinity;
  for (const l of lines) {
    for (let i = 1; i < l.length; i++) {
      const a = l[i - 1], b = l[i];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const l2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
      best = Math.min(best, Math.hypot(a[0] + dx * t - p[0], a[1] + dy * t - p[1]));
    }
  }
  return best;
}
