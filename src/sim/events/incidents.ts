/**
 * Random incidents: events that happen on their own while live traffic runs.
 *
 * The worker asks `IncidentGenerator.tick` once per step. On the simulation
 * clock (so incidents pause and speed up with the traffic) it decides when the
 * next one happens, what it is and where: a stretch of road inside the middle
 * of the simulated area, away from other events, chosen in proportion to how
 * much traffic the road carries. The main thread then adds it to the Events
 * list like any other event, marked `auto`, and removes it once it has cleared.
 */
import { pointAt } from '../../core/geometry/polyline';
import type { RoadGraph, SimLink, XY } from '../network/types';
import { createRandom, pickWeighted } from '../engine/random';
import type { TrafficEventDef, TrafficEventType } from './types';

/** Event types that can happen on their own. */
export type IncidentType = Extract<TrafficEventType, 'breakdown' | 'collision' | 'roadworks' | 'emergency' | 'pursuit'>;
export const INCIDENT_TYPES: IncidentType[] = ['breakdown', 'collision', 'roadworks', 'emergency', 'pursuit'];

export type IncidentFrequency = 'rare' | 'sometimes' | 'often';

export interface IncidentSettings {
  on: boolean;
  often: IncidentFrequency;
  types: IncidentType[];
}

export const INCIDENTS_OFF: IncidentSettings = { on: false, often: 'sometimes', types: [...INCIDENT_TYPES] };

/** Mean simulated seconds between incidents. */
export const INCIDENT_EVERY: Record<IncidentFrequency, number> = { rare: 40 * 60, sometimes: 15 * 60, often: 5 * 60 };
/** Most random incidents going on at once. */
export const INCIDENT_MAX: Record<IncidentFrequency, number> = { rare: 2, sometimes: 4, often: 7 };

/** How common each kind is, relative to the others. */
const TYPE_WEIGHT: Record<IncidentType, number> = { breakdown: 40, collision: 25, emergency: 18, roadworks: 9, pursuit: 8 };

/** How much traffic a road class carries (a spot is picked in proportion to length × this). */
const CLASS_WEIGHT: Record<string, number> = {
  motorway: 5, trunk: 4, primary: 3, secondary: 2, tertiary: 1.4, minor: 0.5, unclassified: 0.5, residential: 0.4,
};
/** Classes busy enough for roadworks that matter and for a pursuit to start on. */
const MAIN = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);

/** Nearest an incident is placed to another event, metres. */
export const INCIDENT_SPACING = 250;

/** One incident: the main thread adds it to the Events list as it stands. */
export interface IncidentPick {
  type: IncidentType;
  /** Local metres; the worker converts it to a map position. */
  xy: XY;
  /** Class of the road there (named on the map when the map has no name for it). */
  roadClass: string;
  /** The options for its type (and a seed), as in a `TrafficEventDef`. */
  def: Partial<TrafficEventDef>;
}

/**
 * A spot for an incident of this type: on a link of a suitable road at ground
 * level, at least 20 m from either end, inside `inner` (local metres
 * [minX, minY, maxX, maxY]) and `INCIDENT_SPACING` from every point of `avoid`.
 * Null when there is none.
 */
export function incidentSpot(graph: RoadGraph, type: IncidentType, inner: [number, number, number, number], avoid: XY[], rnd: () => number): { xy: XY; link: SimLink } | null {
  const links: SimLink[] = [];
  const weights: number[] = [];
  let total = 0;
  for (const l of graph.links) {
    const w = CLASS_WEIGHT[l.spec.roadClass];
    if (!w || l.ring || l.spec.ramp || l.levels || l.length < 80) continue;
    if ((type === 'roadworks' || type === 'pursuit') && !MAIN.has(l.spec.roadClass)) continue;
    const mid = l.line[l.line.length >> 1];
    if (mid[0] < inner[0] || mid[1] < inner[1] || mid[0] > inner[2] || mid[1] > inner[3]) continue;
    links.push(l);
    weights.push(l.length * w);
    total += l.length * w;
  }
  // A few tries: a pick too close to another event is drawn again.
  for (let attempt = 0; attempt < 12; attempt++) {
    const i = pickWeighted(weights, total, rnd);
    if (i < 0) return null;
    const l = links[i];
    const p = pointAt(l.line, 20 + rnd() * (l.length - 40), l.cum).point;
    if (p[0] < inner[0] || p[1] < inner[1] || p[0] > inner[2] || p[1] > inner[3]) continue;
    if (avoid.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < INCIDENT_SPACING)) continue;
    return { xy: p, link: l };
  }
  return null;
}

/** The options a random incident of this type gets. */
export function incidentOptions(type: IncidentType, rnd: () => number): Partial<TrafficEventDef> {
  const seed = Math.floor(rnd() * 2 ** 31);
  switch (type) {
    case 'breakdown': return { seed, breakdown: { where: rnd() < 0.85 ? 'auto' : 'lane' } };
    case 'collision': return { seed, collision: { severity: rnd() < 0.75 ? 'minor' : 'serious', air: 'maybe' } };
    case 'roadworks': return {
      seed, roadworks: { lanes: 1, length: 150 + Math.round(rnd() * 5) * 50, control: rnd() < 0.7 ? 'lights' : 'giveway', hours: [1, 2, 4][Math.floor(rnd() * 3)] },
    };
    case 'emergency': {
      const r = rnd();
      const call = r < 0.5 ? 'medical' : r < 0.7 ? 'fire' : 'police';
      return { seed, emergency: { call, air: call === 'medical' && rnd() < 0.15 } };
    }
    case 'pursuit': return { seed, pursuit: { risk: 'medium', ending: 'any', air: 'maybe' } };
  }
}

export class IncidentGenerator {
  private settings: IncidentSettings = INCIDENTS_OFF;
  private readonly rnd: () => number;
  /** Simulated time of the next incident (NaN: not yet drawn). */
  private next = NaN;

  constructor(seed: number) {
    this.rnd = createRandom(seed ^ 0x51ed);
  }

  configure(settings: IncidentSettings, now: number): void {
    const changed = settings.often !== this.settings.often || settings.on !== this.settings.on;
    this.settings = settings;
    if (changed) this.next = NaN;
    if (settings.on && Number.isNaN(this.next)) this.schedule(now, true);
  }

  get on(): boolean {
    return this.settings.on && this.settings.types.length > 0;
  }

  /**
   * Draw the time of the next incident: exponential gaps around the chosen
   * mean, never under a minute. The first after switching on (or changing how
   * often) comes sooner, within half the mean, so it is soon seen to work.
   */
  private schedule(now: number, first = false): void {
    const mean = INCIDENT_EVERY[this.settings.often];
    this.next = now + (first ? 60 + this.rnd() * (mean / 2 - 60) : Math.max(60, -Math.log(1 - this.rnd()) * mean));
  }

  /**
   * Called every step. `running` is how many random incidents are going on
   * (still in the list); `avoid` the places of all events, local metres.
   */
  tick(graph: RoadGraph, now: number, running: number, inner: [number, number, number, number], avoid: XY[]): IncidentPick | null {
    if (!this.on) return null;
    if (Number.isNaN(this.next)) this.schedule(now, true);
    if (now < this.next) return null;
    this.schedule(now);
    if (running >= INCIDENT_MAX[this.settings.often]) return null;
    const types = this.settings.types;
    const weights = types.map((t) => TYPE_WEIGHT[t]);
    const type = types[pickWeighted(weights, weights.reduce((a, b) => a + b, 0), this.rnd)];
    const spot = incidentSpot(graph, type, inner, avoid, this.rnd);
    return spot ? { type, xy: spot.xy, roadClass: spot.link.spec.roadClass, def: incidentOptions(type, this.rnd) } : null;
  }
}
