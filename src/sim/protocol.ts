/**
 * Messages between the map (main thread) and the traffic worker.
 * The worker only reads the design document; it never changes it.
 */
import type { DesignDocument } from '../core/types';
import type { LngLat } from '../core/types';
import type { IncidentSettings } from './events/incidents';
import type { TrafficEventDef, TrafficEventStatus, TrafficEventType } from './events/types';

export type LonLatBox = [west: number, south: number, east: number, north: number];

export interface TrafficSettings {
  /** Simulated seconds per real second. */
  speed: number;
  /** Traffic density multiplier (1 = normal daytime traffic). */
  density: number;
  /** False while paused. */
  running: boolean;
}

export type ToWorker =
  | { type: 'start'; template: string; area: LonLatBox; doc: DesignDocument; settings: TrafficSettings; seed?: number }
  | { type: 'doc'; doc: DesignDocument }
  /** Simulate a different area, keeping the traffic that is inside both. */
  | { type: 'area'; area: LonLatBox }
  | { type: 'settings'; settings: Partial<TrafficSettings> }
  /** Whether the map currently shows vehicle sprites; when not, frames carry stats only. */
  | { type: 'view'; vehicles: boolean }
  /** The Events panel's list of events (sent whole whenever it changes). */
  | { type: 'events'; events: TrafficEventDef[] }
  /** Random incidents: whether they happen, how often and which kinds. */
  | { type: 'incidents'; settings: IncidentSettings }
  /** The part of the map the user can see (clear of the panels): random incidents happen there. */
  | { type: 'viewport'; box: LonLatBox };

export interface FrameStats {
  vehicles: number;
  /** Simulated seconds since the start. */
  time: number;
  arrived: number;
}

/** Properties of each line in the density overlay (one per link: one direction of one carriageway). */
export interface DensityLineProps {
  /** Road class of the link. */
  cls: string;
  /** The road carries traffic both ways on one carriageway: drawn as two side-by-side lines. */
  tw: boolean;
  /** Minor / service road: only shown when it is congested. */
  minor: boolean;
}

export type FromWorker =
  | { type: 'status'; state: 'loading' | 'building' | 'running' | 'error'; message?: string; area?: LonLatBox; links?: number }
  /** Sent after every (re)build: the overlay's lines, feature id = link id, in the direction of travel. */
  | { type: 'network'; lines: GeoJSON.FeatureCollection<GeoJSON.LineString, DensityLineProps> }
  /** Congestion level (0–4) of every link, by link id; about once a second. */
  | { type: 'density'; levels: Uint8Array }
  /** Status of every event, about once a second while there are any. */
  | { type: 'events'; status: TrafficEventStatus[] }
  /** A random incident has happened: the map adds it to the Events list (marked auto). */
  /** Lamps of the drawn signal heads (`${junctionId}|${armId}` → 0 red, 1 amber, 2 green); sent when they change. */
  | { type: 'signals'; heads: Record<string, number> }
  | { type: 'incident'; event: TrafficEventType; at: LngLat; def: Partial<TrafficEventDef>; roadClass: string }
  | {
    type: 'frame';
    /** Vehicles × FRAME_STRIDE floats (see FRAME_STRIDE). */
    data: Float32Array;
    count: number;
    /** Web Mercator (0–1) of the frame origin, and Mercator units per metre there. */
    origin: [number, number];
    unit: number;
    /** Wall-clock ms between frames; the renderer interpolates over it. */
    interval: number;
    stats: FrameStats;
  };

/**
 * Per vehicle: previous pose (x, y, heading), current pose (x, y, heading),
 * kind, colour index, flags. x/y are metres east/north of the frame origin
 * (measured in the Mercator frame, so they line up exactly with the map);
 * heading is radians anticlockwise from east.
 */
export const FRAME_STRIDE = 9;
export const KIND_INDEX = { car: 0, van: 1, bus: 2, lorry: 3, police: 4, ambulance: 5, fire: 6, cone: 7, works: 8, signal: 9, barrier: 10, helicopter: 11 } as const;
export const FLAG_BRAKING = 1;
/** On a bridge. */
export const FLAG_RAISED = 2;
/** In a tunnel: not drawn. */
export const FLAG_TUNNEL = 4;
/** Hazard lights / amber beacons flashing (broken down, recovery). */
export const FLAG_HAZARD = 8;
/** Blue lights flashing (emergency services at an incident). */
export const FLAG_BLUE = 16;
/** On fire (flames and smoke), or burnt out when drawn with the dark paint. */
export const FLAG_FIRE = 32;
/** On a journey for a traffic scenario: outlined so it can be followed. */
export const FLAG_TRIP = 64;
/** Beneath a bridge deck: not drawn (the deck hides it, as the map draws it). */
export const FLAG_COVERED = 128;
