/**
 * Snapshot-based undo/redo. Documents are immutable, so storing references is
 * cheap. Consecutive commits with the same coalesce key (e.g. typing in one
 * field) within `coalesceMs` collapse into a single undo step.
 */
export interface History<T> {
  past: T[];
  present: T;
  future: T[];
  lastKey: string | null;
  lastTime: number;
}

export const HISTORY_LIMIT = 200;

export function createHistory<T>(present: T): History<T> {
  return { past: [], present, future: [], lastKey: null, lastTime: 0 };
}

export function commit<T>(h: History<T>, next: T, coalesceKey?: string, now = Date.now(), coalesceMs = 1500): History<T> {
  if (next === h.present) return h;
  const coalesce = coalesceKey != null && coalesceKey === h.lastKey && now - h.lastTime < coalesceMs && h.past.length > 0;
  const past = coalesce ? h.past : [...h.past, h.present].slice(-HISTORY_LIMIT);
  return { past, present: next, future: [], lastKey: coalesceKey ?? null, lastTime: now };
}

export function undo<T>(h: History<T>): History<T> {
  if (h.past.length === 0) return h;
  const prev = h.past[h.past.length - 1];
  return { past: h.past.slice(0, -1), present: prev, future: [h.present, ...h.future], lastKey: null, lastTime: 0 };
}

export function redo<T>(h: History<T>): History<T> {
  if (h.future.length === 0) return h;
  const [next, ...rest] = h.future;
  return { past: [...h.past, h.present], present: next, future: rest, lastKey: null, lastTime: 0 };
}
