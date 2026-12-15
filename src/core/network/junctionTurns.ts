import type { SignalTimings } from '../types';
import type { JunctionArm } from './junctionGeometry';

export type Turn = 'left' | 'ahead' | 'right';

/** Which way a driver arriving on `from` turns to leave on `to` (traffic keeps left). */
export function turnOf(from: JunctionArm, to: JunctionArm): Turn {
  const ix = -from.dir[0], iy = -from.dir[1];
  const cross = ix * to.dir[1] - iy * to.dir[0];
  const dot = ix * to.dir[0] + iy * to.dir[1];
  const angle = (Math.atan2(cross, dot) * 180) / Math.PI;
  return Math.abs(angle) < 35 ? 'ahead' : angle > 0 ? 'left' : 'right';
}

/**
 * Signal stages as the panel shows them: approaches that get a green together
 * ('opposite': opposite approaches share a stage; 'each': one per approach).
 * Mirrors how the traffic simulation groups its phases.
 */
export function signalStages(arms: JunctionArm[], phasing: SignalTimings['phasing']): JunctionArm[][] {
  const from = arms.filter((a) => a.inbound);
  if (phasing === 'each') return from.map((a) => [a]);
  const used = new Set<JunctionArm>();
  const stages: JunctionArm[][] = [];
  for (const a of from) {
    if (used.has(a)) continue;
    used.add(a);
    const stage = [a];
    for (const b of from) {
      if (used.has(b)) continue;
      if (a.dir[0] * b.dir[0] + a.dir[1] * b.dir[1] < -0.75) { stage.push(b); used.add(b); }
    }
    stages.push(stage);
  }
  return stages;
}
