/**
 * Congestion levels for the traffic density overlay (Google Maps style):
 *   0 green     free-flowing
 *   1 yellow    moderate traffic
 *   2 orange    heavy traffic
 *   3 red       severe congestion
 *   4 dark red  stationary traffic
 *
 * Each link (one direction of one carriageway) is measured from the traffic
 * on it: average speed against free-flow speed, and how much of the road
 * (length × lanes) is taken up by vehicles and by queues. Measurements are
 * smoothed over about half a minute of simulated time so the colours show
 * conditions, not single vehicles.
 */
import type { RoadGraph } from '../network/types';
import type { TrafficEngine } from './engine';

export const CONGESTION_LEVELS = ['free', 'moderate', 'heavy', 'severe', 'stationary'] as const;
export type CongestionLevel = 0 | 1 | 2 | 3 | 4;

/** Line colours for each level. */
export const CONGESTION_COLOURS = ['#1fb85a', '#f4cf2f', '#f39222', '#e2382b', '#8c1111', '#3a3f48'] as const;
/** Level of a road closed to traffic (an event closed it): drawn charcoal. */
export const CLOSED_LEVEL = 5;

/** Seconds of simulated time the measurements are averaged over. */
const SMOOTHING = 30;
/** How often (simulated seconds) traffic is measured. */
export const SAMPLE_INTERVAL = 0.5;

/** Level from the measurements (exported for tests). */
export function congestionLevel(speedRatio: number, occupancy: number, stoppedShare: number): CongestionLevel {
  let level: CongestionLevel = speedRatio >= 0.75 ? 0 : speedRatio >= 0.55 ? 1 : speedRatio >= 0.35 ? 2 : speedRatio >= 0.15 ? 3 : 4;
  // A full road is congested whatever the speed reading says; a standstill
  // (dark red) needs the traffic to have actually stopped.
  const byOccupancy: CongestionLevel = occupancy < 0.35 ? 0 : occupancy < 0.5 ? 1 : occupancy < 0.65 ? 2 : 3;
  if (byOccupancy > level) level = byOccupancy;
  if (stoppedShare > 0.5 && speedRatio < 0.25) level = 4;
  return level;
}

export class DensityTracker {
  private readonly n: number;
  private ratio: Float64Array;
  private occ: Float64Array;
  private stop: Float64Array;
  private weight: Float64Array;
  private raw;
  private capacity: Float64Array;
  private sinceSample = 0;
  readonly levels: Uint8Array;

  constructor(graph: RoadGraph) {
    const n = (this.n = graph.links.length);
    this.ratio = new Float64Array(n).fill(1);
    this.occ = new Float64Array(n);
    this.stop = new Float64Array(n);
    this.weight = new Float64Array(n);
    this.levels = new Uint8Array(n);
    this.capacity = Float64Array.from(graph.links, (l) => Math.max(1, l.length * l.lanes));
    this.raw = { ratioSum: new Float64Array(n), ratioN: new Float64Array(n), occupied: new Float64Array(n), stopped: new Float64Array(n) };
  }

  /** Call after the engine has advanced `dt` simulated seconds. */
  update(engine: TrafficEngine, dt: number): void {
    this.sinceSample += dt;
    if (this.sinceSample < SAMPLE_INTERVAL) return;
    const step = this.sinceSample;
    this.sinceSample = 0;
    const r = this.raw;
    r.ratioSum.fill(0); r.ratioN.fill(0); r.occupied.fill(0); r.stopped.fill(0);
    engine.congestionSample(r);
    const a = Math.min(1, step / SMOOTHING);
    for (let i = 0; i < this.n; i++) {
      // Early on, follow the measurements closely; then settle to the average.
      const w = Math.max(a, 1 / (this.weight[i] + 1));
      this.weight[i] = Math.min(this.weight[i] + 1, 1e6);
      const sample = r.ratioN[i] ? r.ratioSum[i] / r.ratioN[i] : 1;
      // An empty road recovers more slowly than a measured one changes.
      const wr = r.ratioN[i] ? w : w * 0.5;
      this.ratio[i] += wr * (sample - this.ratio[i]);
      this.occ[i] += w * (r.occupied[i] / this.capacity[i] - this.occ[i]);
      this.stop[i] += w * ((r.occupied[i] ? r.stopped[i] / r.occupied[i] : 0) - this.stop[i]);
      this.levels[i] = engine.isClosed(i) ? CLOSED_LEVEL : congestionLevel(this.ratio[i], this.occ[i], this.stop[i]);
    }
  }
}
