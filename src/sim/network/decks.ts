/**
 * Where the bridge decks are, so that a vehicle passing beneath one can be
 * hidden (the map draws the deck over the road below; vehicles are drawn on
 * their own canvas above the map, so the simulation says which are covered).
 *
 * A deck is every stretch of link or connector path above ground, widened to
 * its carriageway's edges plus a little for the parapet. Lookups go through a
 * coarse grid, so asking for every vehicle every frame costs next to nothing
 * where there are no bridges.
 */
import type { RoadGraph, XY } from './types';

const CELL = 40;
/** Beyond the carriageway edge: hard strip, parapet and the casing drawn round a deck (m). */
const EDGE = 1.5;

export class DeckIndex {
  /** Flat segments: x0, y0, x1, y1, half width, level. */
  private readonly segs: number[] = [];
  private readonly cells = new Map<number, number[]>();

  constructor(graph: RoadGraph) {
    for (const L of graph.links) {
      const lv = L.levels;
      if (!lv) continue;
      const r = (L.lanes * L.laneWidth) / 2 + EDGE;
      for (let i = 0; i < lv.length; i += 3) if (lv[i + 2] > 0) this.addLine(slice(L.line, L.cum, lv[i], lv[i + 1]), r, lv[i + 2]);
    }
    for (const P of graph.paths) {
      if (!P.level || P.level <= 0) continue;
      this.addLine(P.line, graph.links[P.from].laneWidth / 2 + EDGE, P.level);
    }
  }

  /** No decks in the area at all. */
  get empty(): boolean {
    return this.segs.length === 0;
  }

  /** Whether a deck above `level` covers the point (local metres). */
  covers(x: number, y: number, level: number): boolean {
    if (!this.segs.length) return false;
    const list = this.cells.get(key(Math.floor(x / CELL), Math.floor(y / CELL)));
    if (!list) return false;
    const s = this.segs;
    for (const i of list) {
      if (s[i + 5] <= level) continue;
      const ax = s[i], ay = s[i + 1], dx = s[i + 2] - ax, dy = s[i + 3] - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
      const ex = ax + dx * t - x, ey = ay + dy * t - y;
      if (ex * ex + ey * ey < s[i + 4] * s[i + 4]) return true;
    }
    return false;
  }

  private addLine(line: XY[], r: number, level: number): void {
    for (let k = 1; k < line.length; k++) {
      const [x0, y0] = line[k - 1], [x1, y1] = line[k];
      const i = this.segs.length;
      this.segs.push(x0, y0, x1, y1, r, level);
      const c0 = Math.floor((Math.min(x0, x1) - r) / CELL), c1 = Math.floor((Math.max(x0, x1) + r) / CELL);
      const d0 = Math.floor((Math.min(y0, y1) - r) / CELL), d1 = Math.floor((Math.max(y0, y1) + r) / CELL);
      for (let cx = c0; cx <= c1; cx++) for (let cy = d0; cy <= d1; cy++) {
        const kk = key(cx, cy);
        const list = this.cells.get(kk);
        if (list) list.push(i); else this.cells.set(kk, [i]);
      }
    }
  }
}

const key = (cx: number, cy: number) => (cx + 0x8000) * 0x10000 + (cy + 0x8000);

/** The part of a line between two distances along it. */
function slice(line: XY[], cum: number[], from: number, to: number): XY[] {
  const at = (s: number): XY => {
    let k = 1;
    while (k < line.length - 1 && cum[k] < s) k++;
    const span = cum[k] - cum[k - 1];
    const t = span > 0 ? Math.max(0, Math.min(1, (s - cum[k - 1]) / span)) : 0;
    return [line[k - 1][0] + (line[k][0] - line[k - 1][0]) * t, line[k - 1][1] + (line[k][1] - line[k - 1][1]) * t];
  };
  const out: XY[] = [at(from)];
  for (let k = 0; k < line.length; k++) if (cum[k] > from && cum[k] < to) out.push(line[k]);
  out.push(at(to));
  return out;
}
