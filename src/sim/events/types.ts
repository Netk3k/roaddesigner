/**
 * Traffic events: definitions (made in the Events panel, kept in their own
 * store slice, never part of the design document) and the status the
 * traffic worker reports for each.
 */
import type { LngLat } from '../../core/types';

export type TrafficEventType = 'breakdown' | 'collision' | 'roadworks' | 'closure' | 'emergency' | 'pursuit' | 'scenario';

/** How long incidents take to clear: quicker or slower than real life. */
export type EventTiming = 'short' | 'realistic' | 'long';
export const TIMING_FACTOR: Record<EventTiming, number> = { short: 0.35, realistic: 1, long: 1.8 };

export interface BreakdownOptions {
  /**
   * 'auto': on the hard shoulder of a motorway or the verge of a single
   * carriageway (traffic slows past), in the nearside lane of other roads
   * with several lanes (traffic merges past). 'lane': always in the lane.
   */
  where: 'auto' | 'lane';
}

export interface CollisionOptions {
  /**
   * 'minor': a shunt that blocks a lane until the vehicles are moved to the
   * side (25–40 min in all). 'serious': the carriageway is closed while the
   * emergency services work (police, ambulance, fire), trapped traffic is let
   * past later, and the road reopens after 1–2 hours.
   */
  severity: 'minor' | 'serious';
  /** Serious collisions: an air ambulance comes too ('maybe': about half the time). */
  air?: 'maybe' | 'yes' | 'no';
}

export interface RoadworksOptions {
  /**
   * Lanes coned off, from the side of the road under the click (at least one
   * lane always stays open). 'all': the carriageway is closed (both directions
   * of a single carriageway) and traffic is diverted. On a single carriageway
   * with one lane each way, closing one lane leaves one lane for both
   * directions, run by `control`.
   */
  lanes: 1 | 2 | 'all';
  /** Length of the works, metres (kept within the stretch of road between junctions). */
  length: number;
  /** Single carriageways: temporary traffic lights, or the works side gives way to oncoming traffic. */
  control: 'lights' | 'giveway';
  /** Simulated hours until the works are finished (null: until removed). */
  hours: number | null;
}

export interface ClosureOptions {
  /**
   * 'both': the road is closed in both directions (both carriageways of a dual
   * carriageway); 'one': only the direction (carriageway) under the click.
   */
  which: 'both' | 'one';
  /** 'planned': barriers and signs; 'police': a police car blocks the road at the barrier, blue lights on. */
  reason: 'planned' | 'police';
  /** Simulated hours until it reopens (null: until reopened by removing it). */
  hours: number | null;
}

export interface EmergencyOptions {
  /**
   * 'medical': someone taken ill by the road; an ambulance stops beside them
   * (and an air ambulance lands in a field nearby if `air`), then takes them
   * to hospital. 'fire': a vehicle on fire on the hard shoulder or verge; a
   * fire engine and police attend, the lane beside it is closed until the
   * fire is out, then the wreck waits for recovery. 'police': a police car
   * pulls a vehicle over onto the hard shoulder or verge; both drive off after.
   */
  call: 'medical' | 'fire' | 'police';
  /** Medical calls: an air ambulance comes as well. */
  air: boolean;
}

export interface PursuitOptions {
  /**
   * Chance of the suspect losing control on each risky manoeuvre (cutting in
   * tight, undertaking, overtaking into the oncoming lane, pushing through a
   * junction): 'never', or about 2 / 5 / 10 % a time.
   */
  risk: 'never' | 'low' | 'medium' | 'high';
  /**
   * How it ends. 'any': left to chance (a crash if the suspect loses
   * control, otherwise caught or away when the chase has gone on a few
   * minutes). 'crash': a single-vehicle crash that closes the road.
   * 'caught': stopped with a stinger (or boxed in) and arrested. 'escape':
   * the suspect gets away and the pursuit is called off.
   */
  ending: 'any' | 'crash' | 'caught' | 'escape';
  /** A police helicopter joins the chase ('maybe': about half the time). */
  air: 'maybe' | 'yes' | 'no';
}

/** Vehicles a scenario sends. */
export type ScenarioVehicles = 'mixed' | 'cars' | 'vans' | 'lorries' | 'buses';

export interface ScenarioOptions {
  /** Where the journeys end (the event's `at` is where they start). */
  to: LngLat;
  /** The road there, as the map names it. */
  toRoad: string;
  vehicles: ScenarioVehicles;
  /** How many vehicles in all (null: keep sending until removed). */
  count: number | null;
  /** Vehicles sent a minute. */
  rate: number;
}

/** Journey statistics of a scenario, simulated seconds. */
export interface TripStats {
  sent: number;
  arrived: number;
  /** On the road now. */
  driving: number;
  /** Couldn't get there (stuck for good, or the network changed under them). */
  lost: number;
  /** Mean, quickest and slowest journey of those that arrived (null: none yet). */
  mean: number | null;
  best: number | null;
  worst: number | null;
  /** The journey at the speed limits with no other traffic. */
  free: number;
  /** Length of the route, metres. */
  length: number;
}

export interface TrafficEventDef {
  id: string;
  /** Short number shown on the map marker and in the panel. */
  number: number;
  type: TrafficEventType;
  /** Where it happens; the worker finds the carriageway and lane under it after every rebuild. */
  at: LngLat;
  /** The road there, as the map names it (for the panel). */
  road: string;
  paused: boolean;
  timing: EventTiming;
  /** Random seed for the event's own choices (durations, vehicle). */
  seed: number;
  breakdown?: BreakdownOptions;
  collision?: CollisionOptions;
  roadworks?: RoadworksOptions;
  closure?: ClosureOptions;
  emergency?: EmergencyOptions;
  pursuit?: PursuitOptions;
  scenario?: ScenarioOptions;
  /** Happened on its own (random incidents): removed from the list once it has cleared. */
  auto?: boolean;
}

export type EventState =
  /** Running. */
  | 'active'
  | 'paused'
  /** Its place is outside the simulated area (or traffic hasn't loaded yet): waiting. */
  | 'outside'
  /** No road for traffic near its place. */
  | 'unplaced'
  /** Cleared; nothing more happens. */
  | 'done'
  /** Stopped by an error in the event's own code (the phase says what); the traffic carries on. */
  | 'failed';

export interface TrafficEventStatus {
  id: string;
  state: EventState;
  /** What is happening now ("Waiting for recovery", "Recovery truck on scene", …). */
  phase: string;
  /** Simulated seconds since the event started. */
  elapsed: number;
  /** Simulated seconds until it is expected to clear (null: not known). */
  remaining: number | null;
  /** Lanes blocked now / lanes of the carriageway. */
  blocked?: [number, number];
  /** Where it is now, when it has moved from where it was placed (a pursuit). */
  at?: LngLat;
  /** Scenarios: the journeys so far, and the route they take (for the map). */
  trips?: TripStats;
  route?: LngLat[];
}

export const EVENT_TYPES: { type: TrafficEventType; label: string; hint: string }[] = [
  { type: 'breakdown', label: 'Breakdown', hint: 'A vehicle breaks down. Recovery arrives in 20–45 min and tows it away.' },
  { type: 'collision', label: 'Collision', hint: 'A road traffic collision. Minor: a lane is blocked until the vehicles are moved aside. Serious: the road is closed while police, ambulance and fire crews work.' },
  { type: 'roadworks', label: 'Roadworks', hint: 'Lanes coned off with a lower speed limit; temporary lights on single carriageways; or the road closed. They stay for the time you set or until removed.' },
  { type: 'closure', label: 'Closure', hint: 'Close the stretch of road under the click (one direction or both) between its junctions: traffic is diverted. Reopens after the time you set or when removed.' },
  { type: 'pursuit', label: 'Pursuit', hint: 'A driver fails to stop for police and flees, weaving through traffic, with patrol cars (and maybe a helicopter) behind. It ends in a crash, an arrest or an escape.' },
  { type: 'scenario', label: 'Scenario', hint: 'Send your own flow of traffic from a start to a destination you pick on the map (which vehicles, how many, how often) and time their journeys.' },
  { type: 'emergency', label: '999 call', hint: 'Emergency services answer a call by the road: they drive there on blue lights from the nearest station (or from beyond the area) while traffic makes way, then leave again.' },
];

export const EVENT_LABEL: Record<TrafficEventType, string> = { breakdown: 'Breakdown', collision: 'Collision', roadworks: 'Roadworks', closure: 'Road closure', emergency: 'Emergency call', pursuit: 'Police pursuit', scenario: 'Traffic scenario' };
