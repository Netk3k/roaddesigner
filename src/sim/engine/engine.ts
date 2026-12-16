/**
 * The traffic engine: vehicles driving on the road graph.
 *
 *  - Car-following: Intelligent Driver Model (safe gaps, smooth braking),
 *    with curve speeds and speed-limit changes anticipated ahead.
 *  - Lanes: vehicles pick the lane their next turn needs, overtake on
 *    multi-lane roads and return to the nearside lane (keep left).
 *  - Junctions: give way by priority (minor roads to major roads, right turns
 *    to oncoming traffic, roundabout entries to circulating traffic), traffic
 *    signals with phases, no entering a junction whose exit is blocked.
 *  - Routing: shortest time from where a vehicle enters to where it leaves.
 *  - Spawning: vehicles enter at road ends (mostly the edge of the simulated
 *    area) to keep the requested density, and leave when they arrive.
 *
 * Framework-free and deterministic for a given seed, so it runs in a Web
 * Worker and in headless tests alike. Positions are local metres (graph frame).
 */
import { cross, dot, sub, type XY } from '../../core/geometry/polyline';
import { laneOffset, linkLevel } from '../network/build';
import type { RoadGraph, SimLink, SimPath } from '../network/types';
import { DEFAULT_ALL_RED, DEFAULT_GREEN, SIGNAL_AMBER } from '../../core/types';
import { assignPlaces, joinedToMain, mainNetwork, type PlacePoint } from './demand';
import { createRandom, pickWeighted } from './random';
import { Router } from './routing';
import { EMERGENCY_SIZE, VEHICLE_KINDS, VEHICLE_PARAMS, vehicleMix, type EmergencyKind, type VehicleKind, type VehicleParams } from './vehicleTypes';

export const SIM_DT = 0.1;
const LAT_ACCEL = 2.5; // comfortable sideways acceleration on bends, m/s²
/** Most road ends that traffic is routed to (keeps routing fast in big areas). */
const MAX_DESTINATIONS = 48;
const STUCK_LIMIT = 90; // s at a standstill before a vehicle is taken out (gridlock breaker)
/** How often (s) the time each link takes is measured again and routes follow it. */
const LINK_TIME_EVERY = 30;
/** Link times weigh the last couple of minutes most (s). */
const LINK_TIME_MEMORY = 120;
/** Longest delay (s) a link is reckoned to add, however jammed. */
const LINK_DELAY_MAX = 600;
/** Share of drivers who look for a quicker way when the link times change. */
const REPLAN_SHARE = 0.5;
/** How strongly delay puts people off a trip: a trip that takes r times as long is made with chance r^−this. */
const DELAY_ELASTICITY = 3;
/** Time (s) on a link beyond its speed-limit time that is just normal driving (slowing for the junction, pulling away), not delay. */
const DELAY_SLACK = 6;
const GREEN = 0, AMBER = 1, RED = 2, NO_SIGNAL = -1;
/** Numbers per event speed zone: from, to, speed, owner, sideways shift m. */
const ZONE = 5;
/** Numbers per lane closure: from, to, owner, soft (1: a stop line drivers that can't stop in time run through). */
const BLOCK = 4;

export interface Vehicle {
  id: number;
  kind: VehicleKind;
  p: VehicleParams;
  /** Personal factor on the speed limit (some drive a little faster or slower). */
  speedFactor: number;
  route: number[];
  /** Index in `route` of the current link (or of the link the current path leaves). */
  ri: number;
  onPath: boolean;
  link: number;
  lane: number;
  path: number;
  /** Path planned at the end of the current link; −1 when the vehicle leaves there. */
  next: number;
  track: number;
  s: number;
  v: number;
  acc: number;
  /** Sideways offset still to be driven after a lane change (m, left positive). */
  lat: number;
  committed: boolean;
  /** Seconds at a standstill. */
  wait: number;
  /** Seconds held at the end of a link in a lane that can't make the planned turn. */
  wrongLane: number;
  /** Lane this vehicle is waiting to move into (−1: none); traffic there lets it in. */
  wantLane: number;
  laneTimer: number;
  idx: number;
  slot: number;
  /** Held by a traffic event (its id, 0: not held): stops and stays where it is, an obstruction in its lane. */
  held: number;
  /** While held: how it is drawn (an emergency vehicle, 0: as its kind), and its pose skewed off the lane (radians, metres left). */
  look: EmergencyKind | null;
  skew: number;
  nudge: number;
  /** Blue lights and sirens: priority at junctions, traffic ahead makes way. */
  siren: boolean;
  /** Where on the last link of its route it stops (an emergency vehicle going to an incident); −1: drives on and leaves. */
  dest: number;
  /** Has got to `dest` (or as near as it can). */
  reached: boolean;
  /** Making way for an emergency vehicle (its id, 0: not), until `yieldUntil`, at no more than `yieldSpeed`. */
  yieldTo: number;
  yieldUntil: number;
  yieldSpeed: number;
  /** Drawn sideways offset (m, left positive) easing towards `shiftTo`: pulled over, or driving down the gap. */
  shift: number;
  shiftTo: number;
  /** Fleeing the police: drives fast, weaves through the gaps in traffic (only real ones), pushes through junctions. */
  flee: boolean;
  /** A police car in a pursuit: keeps up with the vehicle it chases. */
  chase: boolean;
  /**
   * Overtaking in the oncoming lane of a single carriageway: the id of the
   * last vehicle it means to get past (0: in its own lane). Meanwhile traffic
   * in its own lane doesn't follow it.
   */
  out: number;
  /** Had to give up an overtake (oncoming traffic): dropping back in behind. */
  outAbort: boolean;
  /** Must stop within `stopGap` metres (for an overtaker in the way), until `stopUntil`. */
  stopGap: number;
  stopUntil: number;
  /** Risky manoeuvres so far (cutting in tight, undertaking, overtaking into the oncoming lane, pushing through a junction). */
  risky: number;
  /** Most it can do, m/s (Infinity: no limit of its own): tyres let down by a stinger. */
  cap: number;
  /**
   * On a journey for a traffic scenario (the scenario's number, 0: not):
   * it drives to `arriveAt` metres along the last link of its route and
   * leaves the road there, which is recorded as an arrival.
   */
  trip: number;
  arriveAt: number;
  /** The router's link-time version when its route was last chosen or checked. */
  routeVer: number;
}

/** A scenario vehicle that reached its destination (or was lost on the way: `arrived` false). */
export interface TripEnd { trip: number; id: number; time: number; arrived: boolean }

/** What an emergency vehicle drives like (it is drawn as itself). */
const EMERGENCY_BASE: Record<EmergencyKind, VehicleKind> = { police: 'car', ambulance: 'van', fire: 'lorry' };
const MPH_E = 0.44704;
const EMERGENCY_PARAMS: Record<EmergencyKind, VehicleParams> = {
  police: { ...VEHICLE_PARAMS.car, ...EMERGENCY_SIZE.police, accel: 2.4, brake: 3.4, maxSpeed: 110 * MPH_E },
  ambulance: { ...VEHICLE_PARAMS.van, ...EMERGENCY_SIZE.ambulance, accel: 1.9, brake: 3.0, maxSpeed: 90 * MPH_E },
  fire: { ...VEHICLE_PARAMS.lorry, ...EMERGENCY_SIZE.fire, accel: 1.3, brake: 2.6, maxSpeed: 75 * MPH_E },
};
/** How far ahead of an emergency vehicle traffic makes way (m). */
const YIELD_AHEAD = 220;
/** A car fleeing the police: quick off the mark, brakes hard, sits close. */
const FLEE_PARAMS: VehicleParams = { ...VEHICLE_PARAMS.car, accel: 3.2, brake: 4.5, headway: 0.6, minGap: 1.5, maxSpeed: 125 * MPH_E };
/** A patrol car in a pursuit: driven harder. */
const CHASE_PARAMS: VehicleParams = { ...EMERGENCY_PARAMS.police, accel: 3.0, brake: 4.2, headway: 0.9 };
/** Overtaking on a single carriageway: room kept from oncoming traffic, m. */
const PASS_MARGIN = 45;

/** A vehicle carried over from a previous network (positions in this graph's local metres). */
export interface CarriedVehicle {
  id: number;
  kind: VehicleKind;
  x: number;
  y: number;
  /** Radians anticlockwise from east. */
  heading: number;
  v: number;
}

export interface EngineOptions {
  seed?: number;
  /** Traffic density multiplier: 1 = normal, 0.3 = quiet, 2.5 = very busy. */
  density?: number;
  /**
   * People respond to delay (default true): fewer set off into a jam. Off,
   * demand stays fixed whatever the queues (for testing what a junction can
   * pass at a set flow).
   */
  respondToDelay?: boolean;
  /**
   * Buildings (local metres): trips start and end at them, and only through
   * traffic uses the area's edges, on motorways and dual carriageways.
   * Absent or none near a road: trips run between road ends.
   */
  places?: PlacePoint[];
}

export interface LinkStats {
  vehicles: number;
  /** Mean speed, m/s (the speed limit when empty). */
  meanSpeed: number;
  /** Vehicles crawling or stopped (< 2 m/s). */
  queued: number;
}

/**
 * Traffic entering at a road end, vehicles per hour per lane at normal
 * density, by road class (typical UK daytime flows). Road ends inside the
 * area (cul-de-sacs, estates) stand for the homes there and feed less.
 */
const CLASS_FLOW: Record<string, number> = {
  motorway: 900, trunk: 600, primary: 400, secondary: 250, tertiary: 120, minor: 15, service: 6,
};
/** Safety cap on vehicles in one simulated area. */
const MAX_VEHICLES = 6000;

export class TrafficEngine {
  readonly graph: RoadGraph;
  readonly router: Router;
  time = 0;
  density: number;
  /** Fewer trips are made when the way is badly delayed (see EngineOptions). */
  respondToDelay: boolean;
  readonly vehicles: Vehicle[] = [];
  /** `deterred`: trips not made because the way was badly delayed (people set off later or go another way). */
  readonly counters = { spawned: 0, arrived: 0, removedStuck: 0, laneChanges: 0, deterred: 0 };
  /** Scenario journeys that ended since they were last taken (`takeTripEnds`). */
  private tripEnds: TripEnd[] = [];

  private rnd: () => number;
  private nextId = 1;
  private laneBase: Int32Array;
  private pathBase: number;
  private trackLen: Float64Array;
  /** Per-link constants read every step, kept flat (cheaper than the link objects). */
  private linkSpeed: Float64Array;
  private linkLanes: Int32Array;
  private linkRamp: Uint8Array;
  /** Per movement: how many others merge into the same lane (0: none). */
  private mergeCount: Int32Array;
  /** Track geometry, flat (x0, y0, x1, y1, …) with distances along, per lane track's link / per path (for poseInto). */
  private trackXY: Float64Array[];
  private trackCum: Float64Array[];
  /** Per track: how many vehicles on it want to move to another lane (see want()). */
  private wanting: Int32Array;
  private trackVeh: Vehicle[][];
  private pathSpeed: Float64Array;
  private pathRank: Int8Array;
  private pathConflicts: number[][];
  /** For each conflict of a path: distance along the *other* path to where they meet. */
  private pathConflictAt: number[][];
  private pathReserve: Int32Array;
  /** Connector paths feeding each lane track. */
  private feeders: number[][];
  /** Curve speed caps along each link: [s0, v0, s1, v1, …]. */
  private linkCaps: Float64Array[];
  private linkSignal: Int8Array;
  /** When each signalled approach last turned red. */
  private linkRedSince: Float64Array;
  /** Paths whose traffic merges into the same lane as each path. */
  private mergeWith: number[][];
  private crossed: boolean[];
  private signals: { node: number; phases: number[][]; greens: number[]; allRed: number; uniform: boolean; cycle: number; offset: number }[] = [];
  private entries: number[] = [];
  private entryW: Float64Array;
  private entryTotal = 0;
  /** Destinations traffic is routed to (all road ends, or a weighted sample of them in big areas). */
  private exits: number[] = [];
  /** Every link that ends at a road end. */
  private exitSet = new Set<number>();
  private entrySet = new Set<number>();
  private exitW: Float64Array;
  private exitTotal = 0;
  /** Destinations for vans and lorries (deliveries, or through traffic): weights aligned with `exits`. */
  private exitGoodsW: Float64Array;
  private exitGoodsTotal = 0;
  /**
   * Where trips start: road ends (`place` −1) or buildings along a link
   * (`place` = index into the place arrays), with weights for all traffic and
   * for vans and lorries.
   */
  private origins: { link: number; place: number }[] = [];
  private originW: Float64Array;
  private originTotal = 0;
  private originGoodsW: Float64Array;
  private originGoodsTotal = 0;
  /** Buildings per link: index into the place arrays (−1: none), and the stretch they front onto. */
  private placeOf: Int32Array;
  /** Of the traffic heading for a link that is both a way out of the area and has buildings, the share leaving the area. */
  private transitShare: Float32Array;
  private placeLo: number[] = [];
  private placeHi: number[] = [];
  private placeGoods: number[] = [];
  /** Trips start and end at buildings (see EngineOptions.places). */
  readonly buildingTrips: boolean = false;
  private spawnBudget = 0;
  /**
   * Measured link times: vehicles on each link (summed once a second) and
   * vehicles leaving it, since the last measurement; their running means
   * (vehicles, vehicles/s); and the time each link takes (Little's law:
   * vehicles on it ÷ the rate they leave), which the router follows.
   */
  private occSum: Float64Array;
  private outCount: Float64Array;
  private occSamples = 0;
  private stepNo = 0;
  private linkN: Float64Array;
  private linkRate: Float64Array;
  private linkTime: Float64Array;
  private nextLinkTimes = LINK_TIME_EVERY;
  /** Mean free-flow trip time through the area, s. */
  private meanTrip = 0;
  private remainder = 0;
  /** Set by mayEnter when only joining traffic (a merge) holds a vehicle back: where that traffic is. */
  private mergeBlock: { d: number; v: number } | null = null;
  /** Vehicles held by events, per track (lane), for drivers to see a blocked lane ahead. */
  private heldOn = new Map<number, Vehicle[]>();
  /** The link of each lane track. */
  private readonly laneLink: Int32Array;
  /** Emergency vehicles on blue lights, by id. */
  private sirens = new Map<number, Vehicle>();
  /** The other half of each single carriageway with one lane (−1: none), for oncoming traffic to make way. */
  private oppLink: Int32Array;
  /** Lane closures (roadworks, temporary stop lines) per track: flat groups of BLOCK. */
  private closures = new Map<number, number[]>();
  /** Event speed zones per link: flat [from, to, speed m/s, owner, sideways shift m] groups of ZONE. */
  private zones = new Map<number, number[]>();

  constructor(graph: RoadGraph, opts: EngineOptions = {}) {
    this.graph = graph;
    this.rnd = createRandom(opts.seed ?? 1);
    this.density = opts.density ?? 1;
    this.respondToDelay = opts.respondToDelay ?? true;
    const { links, paths, nodes } = graph;

    // Tracks: one per lane of every link, then one per connector path.
    this.laneBase = new Int32Array(links.length);
    let t = 0;
    for (const l of links) { this.laneBase[l.id] = t; t += l.lanes; }
    this.pathBase = t;
    const nTracks = t + paths.length;
    this.trackLen = new Float64Array(nTracks);
    for (const l of links) for (let k = 0; k < l.lanes; k++) this.trackLen[this.laneBase[l.id] + k] = l.length;
    this.linkSpeed = Float64Array.from(links, (l) => l.speed);
    this.linkLanes = Int32Array.from(links, (l) => l.lanes);
    this.linkRamp = Uint8Array.from(links, (l) => (l.spec.ramp ? 1 : 0));
    // Links first, then paths (index: link id, or links.length + path id).
    this.trackXY = [...links, ...paths].map((g) => Float64Array.from(g.line.flat()));
    this.trackCum = [...links, ...paths].map((g) => Float64Array.from(g.cum));
    this.laneLink = new Int32Array(t);
    for (const l of links) for (let k = 0; k < l.lanes; k++) this.laneLink[this.laneBase[l.id] + k] = l.id;
    this.oppLink = new Int32Array(links.length).fill(-1);
    {
      const byEdge = new Map<number, SimLink[]>();
      for (const l of links) if (!l.ring && !l.spec.dual && l.spec.oneway === 0) byEdge.set(l.edge, [...(byEdge.get(l.edge) ?? []), l]);
      for (const group of byEdge.values()) {
        for (const a of group) for (const b of group) {
          if (a === b || a.lanes !== 1) continue;
          const da = sub(a.line[a.line.length - 1], a.line[0]), db = sub(b.line[b.line.length - 1], b.line[0]);
          if (dot(da, db) < 0) this.oppLink[a.id] = b.id;
        }
      }
    }
    for (const p of paths) this.trackLen[t + p.id] = p.length;
    this.trackVeh = Array.from({ length: nTracks }, () => []);
    this.wanting = new Int32Array(nTracks);

    // Connector speeds from how sharply they bend; priority rank of each movement.
    this.pathSpeed = new Float64Array(paths.length);
    this.pathRank = new Int8Array(paths.length);
    for (const p of paths) {
      const A = links[p.from], B = links[p.to];
      const d0 = dirAt(p.line, 0), d1 = dirAt(p.line, p.line.length - 2);
      const theta = Math.abs(Math.atan2(cross(d0, d1), dot(d0, d1)));
      // Joining a faster road from a slip road: drivers are already up to its
      // speed, and the slip tapers in (the short bend where the two lines meet
      // is drawn over a few metres but driven over a long taper).
      const joinFromSlip = A.spec.ramp && !B.spec.ramp && theta < (35 * Math.PI) / 180;
      const limit = joinFromSlip && B.speed > A.speed ? B.speed : Math.min(A.speed, B.speed);
      this.pathSpeed[p.id] = theta < 0.05 || joinFromSlip ? limit : Math.max(4, Math.min(limit, Math.sqrt(LAT_ACCEL * (p.length / theta))));
      this.pathRank[p.id] = (A.yields ? 0 : 2) + (p.turn === 'right' ? 0 : 1);
    }
    // Conflicts: the graph's, plus lanes of one approach merging into the same lane.
    this.pathConflicts = paths.map((p) => p.conflicts.slice());
    for (const l of links) {
      for (const a of l.paths) for (const b of l.paths) {
        if (a < b && paths[a].to === paths[b].to && paths[a].toLane === paths[b].toLane) {
          this.pathConflicts[a].push(b);
          this.pathConflicts[b].push(a);
        }
      }
    }
    this.pathConflictAt = this.pathConflicts.map((qs, pi) => qs.map((q) => meetAlong(paths[pi].line, paths[q].line, paths[q].cum)));
    this.mergeWith = this.pathConflicts.map((qs, pi) => qs.filter((q) => paths[q].to === paths[pi].to && paths[q].toLane === paths[pi].toLane));
    this.mergeCount = Int32Array.from(this.mergeWith, (m) => m.length);
    // Movements that something crosses (not just merges with): only these can block a junction.
    this.crossed = this.pathConflicts.map((qs, pi) => qs.length > this.mergeWith[pi].length);
    this.pathReserve = new Int32Array(paths.length);
    this.feeders = Array.from({ length: t }, () => []);
    for (const p of paths) this.feeders[this.laneBase[p.to] + p.toLane].push(p.id);
    this.linkCaps = links.map(curveCaps);

    // Signals.
    this.linkSignal = new Int8Array(links.length).fill(NO_SIGNAL);
    this.linkRedSince = new Float64Array(links.length).fill(-1e9);
    for (const nd of nodes) {
      if (nd.control !== 'signals' || !nd.phases?.length) continue;
      // Each phase: its green, amber, then all-red before the next phase.
      const greens = nd.phases.map((_, i) => nd.greens?.[i] ?? DEFAULT_GREEN);
      const allRed = nd.allRed ?? DEFAULT_ALL_RED;
      const cycle = greens.reduce((a, g) => a + g + SIGNAL_AMBER + allRed, 0);
      const uniform = greens.every((g) => g === greens[0]);
      this.signals.push({ node: nd.id, phases: nd.phases, greens, allRed, uniform, cycle, offset: this.rnd() * cycle });
      for (const l of nd.in) this.linkSignal[l] = RED;
    }

    // Where traffic enters and leaves.
    const flow = (l: SimLink, boundary: boolean) => (CLASS_FLOW[l.spec.roadClass] ?? 1) * l.lanes * (l.spec.ramp ? 0.5 : 1) * (boundary ? 1 : 0.5);
    for (const l of links) {
      const a = nodes[l.from], b = nodes[l.to];
      if (a.control === 'gateway' && (l.paths.length || b.control === 'gateway')) this.entries.push(l.id);
      if (b.control === 'gateway') this.exits.push(l.id);
    }
    this.entryW = Float64Array.from(this.entries, (l) => flow(links[l], !!nodes[links[l].from].boundary));
    this.exitSet = new Set(this.exits);
    this.entrySet = new Set(this.entries);
    let exitW = this.exits.map((l) => flow(links[l], !!nodes[links[l].to].boundary));
    this.entryTotal = this.entryW.reduce((a, b) => a + b, 0);
    let exitGoodsW = exitW.slice();
    this.placeOf = new Int32Array(links.length).fill(-1);
    this.transitShare = new Float32Array(links.length);
    let origins = this.entries.map((link) => ({ link, place: -1 }));
    let originW = Array.from(this.entryW), originGoodsW = originW.slice();

    // Trips between buildings, plus through traffic on the main roads at the area's edge.
    const main = opts.places?.length ? mainNetwork(graph) : null;
    const pl = main ? assignPlaces(graph, opts.places!, joinedToMain(graph, main)) : null;
    if (main && pl && pl.total > 0) {
      (this as { buildingTrips: boolean }).buildingTrips = true;
      const through = (l: SimLink) => l.spec.roadClass === 'motorway' || l.spec.roadClass === 'trunk' || l.spec.dual
        || (l.spec.oneway !== 0 && l.spec.roadClass === 'primary');
      const intoMain = new Uint8Array(links.length), outOfMain = new Uint8Array(links.length);
      for (const p of paths) { if (main[p.to]) intoMain[p.from] = 1; if (main[p.from]) outOfMain[p.to] = 1; }
      const inT = this.entries.map((l, i) => ({ l, w: this.entryW[i] }))
        .filter(({ l }) => through(links[l]) && (main[l] || intoMain[l]));
      const outT = this.exits.map((l, i) => ({ l, w: exitW[i] }))
        .filter(({ l }) => through(links[l]) && (main[l] || outOfMain[l]));
      const sum = (xs: { w: number }[]) => xs.reduce((a, x) => a + x.w, 0);
      // As many trips as before in all (the road ends' flows set the area's traffic); buildings make the rest.
      const exitAll = exitW.reduce((a, b) => a + b, 0);
      const inScale = Math.max(this.entryTotal - sum(inT), 0.35 * this.entryTotal) / pl.total;
      const outScale = Math.max(exitAll - sum(outT), 0.35 * exitAll) / pl.total;
      pl.links.forEach((l, i) => {
        this.placeOf[l] = i;
        this.placeLo.push(pl.lo[i]); this.placeHi.push(pl.hi[i]); this.placeGoods.push(pl.goods[i]);
      });
      // (A cul-de-sac's houses: trips start on its way out and end on its way in.)
      const from = (i: number) => (pl.use[i] & 1 ? 1 : 0), to = (i: number) => (pl.use[i] & 2 ? 1 : 0);
      origins = [...inT.map(({ l }) => ({ link: l, place: -1 })), ...pl.links.map((link, i) => ({ link, place: i }))];
      originW = [...inT.map((x) => x.w), ...pl.w.map((w, i) => w * inScale * from(i))];
      originGoodsW = [...inT.map((x) => x.w), ...pl.goods.map((w, i) => w * inScale * from(i))];
      this.exits = [...outT.map((x) => x.l), ...pl.links];
      exitW = [...outT.map((x) => x.w), ...pl.w.map((w, i) => w * outScale * to(i))];
      exitGoodsW = [...outT.map((x) => x.w), ...pl.goods.map((w, i) => w * outScale * to(i))];
      for (const { l, w } of outT) {
        const i = this.placeOf[l];
        this.transitShare[l] = i < 0 ? 1 : w / (w + pl.w[i] * outScale * to(i));
      }
    }
    this.origins = origins;
    this.originW = Float64Array.from(originW);
    this.originGoodsW = Float64Array.from(originGoodsW);
    this.originTotal = originW.reduce((a, b) => a + b, 0);
    this.originGoodsTotal = originGoodsW.reduce((a, b) => a + b, 0);
    // In a big area traffic heads for a limited set of destinations, chosen in
    // proportion to how much traffic each takes, so routing stays fast (a few
    // kept for deliveries, so vans and lorries have somewhere to go).
    if (this.exits.length > MAX_DESTINATIONS) {
      const keep: number[] = [];
      const take = (w: number[], n: number) => {
        let total = w.reduce((a, b) => a + b, 0);
        w = w.map((x, i) => (keep.includes(i) ? 0 : x));
        total = w.reduce((a, b) => a + b, 0);
        while (n-- > 0 && total > 1e-9) {
          const i = pickWeighted(w, total, this.rnd);
          keep.push(i);
          total -= w[i];
          w[i] = 0;
        }
      };
      if (this.buildingTrips) take(exitGoodsW.slice(), Math.round(MAX_DESTINATIONS / 6));
      take(exitW.slice(), MAX_DESTINATIONS - keep.length);
      this.exits = keep.map((i) => this.exits[i]);
      exitGoodsW = keep.map((i) => exitGoodsW[i]);
      exitW = keep.map((i) => exitW[i]);
    }
    this.exitW = Float64Array.from(exitW);
    this.exitGoodsW = Float64Array.from(exitGoodsW);
    this.exitTotal = this.exitW.reduce((a, b) => a + b, 0);
    this.exitGoodsTotal = this.exitGoodsW.reduce((a, b) => a + b, 0);

    this.router = new Router(graph, (p) => this.pathSpeed[p]);
    this.occSum = new Float64Array(links.length);
    this.outCount = new Float64Array(links.length);
    this.linkN = new Float64Array(links.length);
    this.linkRate = new Float64Array(links.length);
    this.linkTime = Float64Array.from(this.router.freeTime);
    // Typical free-flow trip time (how long a vehicle spends in the area).
    let sum = 0, n = 0;
    for (let k = 0; k < 120 && n < 60; k++) {
      const r = this.newRoute();
      if (!r) continue;
      sum += r.route.length === 1 ? links[r.route[0]].length / links[r.route[0]].speed : this.router.cost(r.route[0], r.route[r.route.length - 1]) + links[r.route[0]].length / links[r.route[0]].speed;
      n++;
    }
    this.meanTrip = n ? sum / n : 0;
    this.updateSignals();
  }

  /** Number of vehicles the area holds at the current density. */
  /** Vehicles in the area once traffic has settled on free-flowing roads (the flow times the mean trip time). */
  get targetCount(): number { return Math.round(this.spawnRate * this.meanTrip); }

  setDensity(d: number): void { this.density = Math.max(0, d); }

  // ---- running ------------------------------------------------------------------------------------

  /** Advance simulated time (any amount; internally fixed 0.1 s steps). */
  advance(seconds: number): void {
    this.remainder += seconds;
    let n = 0;
    while (this.remainder >= SIM_DT - 1e-9 && n < 600) { this.step(); this.remainder -= SIM_DT; n++; }
    if (n === 600) this.remainder = 0; // don't spiral when far behind
  }

  /**
   * Carry vehicles over from a previous network (after the design changed or
   * the simulated area moved): each is put back on the lane it was driving
   * in, with its speed, and given a new route from there. Vehicles whose road
   * is gone are dropped. Returns how many were placed.
   */
  adopt(cars: CarriedVehicle[]): number {
    const { links } = this.graph;
    const SEARCH = 20;
    const boxes = links.map((l) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of l.line) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      return [x0 - SEARCH, y0 - SEARCH, x1 + SEARCH, y1 + SEARCH];
    });
    let placed = 0;
    for (const c of cars) {
      const hx = Math.cos(c.heading), hy = Math.sin(c.heading);
      let best: { link: SimLink; s: number; lane: number; d: number } | null = null;
      for (let li = 0; li < links.length; li++) {
        const b = boxes[li];
        if (c.x < b[0] || c.x > b[2] || c.y < b[1] || c.y > b[3]) continue;
        const L = links[li];
        const half = (L.lanes * L.laneWidth) / 2 + 1.5;
        for (let i = 0; i + 1 < L.line.length; i++) {
          const [ax, ay] = L.line[i], [bx, by] = L.line[i + 1];
          const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
          if (len < 1e-6) continue;
          const ux = dx / len, uy = dy / len;
          if (ux * hx + uy * hy < Math.cos((35 * Math.PI) / 180)) continue; // driving the other way
          const t = (c.x - ax) * ux + (c.y - ay) * uy;
          if (t < (i === 0 ? -15 : 0) || t > len) continue;
          const lat = -(c.x - ax) * uy + (c.y - ay) * ux; // + = left of travel
          if (Math.abs(lat) > half) continue;
          const d = Math.abs(lat) + Math.max(0, -t);
          if (best && d >= best.d) continue;
          let lane = 0, err = Infinity;
          for (let k = 0; k < L.lanes; k++) {
            const e = Math.abs(laneOffset(L, k) - lat);
            if (e < err) { err = e; lane = k; }
          }
          best = { link: L, s: Math.max(0, L.cum[i] + t), lane, d };
        }
      }
      if (!best) continue;
      const route = this.routeFrom(best.link.id, c.kind);
      if (!route) continue;
      if (this.placeVehicle(c.kind, route, 0, best.lane, best.s, 1, { id: c.id, speed: c.v, clearance: 0.5 })) placed++;
    }
    this.sortTracks();
    return placed;
  }

  /** Fill the network with traffic already under way (call once at start). */
  populate(fraction = 0.85): void {
    const want = Math.round(this.targetCount * fraction);
    for (let k = 0, tries = 0; k < want && tries < want * 4; tries++) {
      const r = this.newRoute();
      if (!r) continue;
      // Somewhere along its route, in proportion to length.
      let total = 0;
      for (const l of r.route) total += this.graph.links[l].length;
      let x = this.rnd() * total, ri = 0;
      while (ri < r.route.length - 1 && x > this.graph.links[r.route[ri]].length) { x -= this.graph.links[r.route[ri]].length; ri++; }
      const link = this.graph.links[r.route[ri]];
      const lane = Math.floor(this.rnd() * link.lanes);
      const s = Math.min(Math.max(0, x), link.length - 1);
      if (this.placeVehicle(r.kind, r.route, ri, lane, s, 0.8)) k++;
    }
    this.sortTracks();
  }

  step(): void {
    const dt = SIM_DT;
    this.time += dt;
    this.updateSignals();
    const V = this.vehicles;
    if (this.sirens.size) this.markYields();

    // 1. Decide accelerations (and junction entry) from the current state.
    for (let i = 0; i < V.length; i++) this.decide(V[i]);

    // 2. Move.
    const done: Vehicle[] = [];
    for (let i = 0; i < V.length; i++) {
      const v = V[i];
      const nv = Math.max(0, v.v + v.acc * dt);
      v.s += (v.v + nv) * 0.5 * dt;
      v.v = nv;
      // (A driver fleeing the police cuts across lanes quickly.)
      if (v.lat !== 0) v.lat = Math.sign(v.lat) * Math.max(0, Math.abs(v.lat) - (v.flee ? 2.6 : 1.1) * dt);
      if (v.shift !== v.shiftTo) v.shift += Math.sign(v.shiftTo - v.shift) * Math.min(Math.abs(v.shiftTo - v.shift), (v.flee ? 3 : 1.3) * dt);
      v.wait = v.v < 0.3 ? v.wait + dt : 0;
      if (this.advanceTracks(v)) { done.push(v); if (v.trip) this.tripEnds.push({ trip: v.trip, id: v.id, time: this.time, arrived: true }); }
      else if (v.trip && v.arriveAt >= 0 && !v.onPath && v.ri >= v.route.length - 1 && v.s >= v.arriveAt) {
        // A scenario vehicle at its destination: journey's end.
        done.push(v);
        this.tripEnds.push({ trip: v.trip, id: v.id, time: this.time, arrived: true });
      } else if (this.buildingTrips && !v.onPath && v.ri >= v.route.length - 1 && this.placeOf[v.link] >= 0 && v.s >= this.arrivalSpot(v) && this.arrivalSpot(v) >= 0) {
        // At the building it was going to: off the road.
        done.push(v);
        this.counters.arrived++;
        this.outCount[v.link]++;
      } else if (v.wait > STUCK_LIMIT && !v.held && !v.look && !v.flee && !this.queuedForEvent(v)) {
        this.counters.removedStuck++; done.push(v);
        if (v.trip) this.tripEnds.push({ trip: v.trip, id: v.id, time: this.time, arrived: false });
      }
    }
    for (const v of done) this.remove(v);
    this.sortTracks();
    if (++this.stepNo % 10 === 0) this.sampleLinks();

    // 3. Lane changes (each vehicle looks every half second or so).
    for (let i = 0; i < V.length; i++) {
      const v = V[i];
      v.laneTimer -= dt;
      if (v.laneTimer <= 0) { v.laneTimer = v.flee ? 0.2 + this.rnd() * 0.2 : 0.4 + this.rnd() * 0.4; this.tryLaneChange(v); }
    }

    // 4. New traffic at the road ends: a steady flow (vehicles per hour), not
    // a fixed head-count, so queues only grow where roads can't cope. A
    // vehicle that finds no room to enter waits outside the area (dropped).
    if (V.length < MAX_VEHICLES) {
      this.spawnBudget += dt * this.spawnRate;
      let attempts = 0;
      while (this.spawnBudget >= 1 && attempts < 12) { this.spawnBudget -= 1; attempts++; this.spawn(); }
    } else this.spawnBudget = 0;
  }

  /** Count the vehicles on each link (once a second); every LINK_TIME_EVERY s, work out link times for the router. */
  private sampleLinks(): void {
    const occ = this.occSum;
    for (const v of this.vehicles) if (!v.onPath) occ[v.link]++;
    this.occSamples++;
    if (this.time < this.nextLinkTimes) return;
    this.nextLinkTimes = this.time + LINK_TIME_EVERY;
    const keep = Math.exp(-LINK_TIME_EVERY / LINK_TIME_MEMORY), add = 1 - keep;
    const free = this.router.freeTime, N = this.linkN, R = this.linkRate, out = this.outCount;
    const T = new Float64Array(free.length);
    for (let l = 0; l < T.length; l++) {
      N[l] = N[l] * keep + add * (occ[l] / this.occSamples);
      R[l] = R[l] * keep + add * (out[l] / LINK_TIME_EVERY);
      // Too little traffic to tell (under half a vehicle on it on average): normal speeds.
      const n = N[l];
      T[l] = n < 0.5 ? free[l] : Math.min(free[l] + LINK_DELAY_MAX, Math.max(free[l], n / Math.max(R[l], 1e-6)));
    }
    occ.fill(0); out.fill(0); this.occSamples = 0;
    this.linkTime = T;
    this.router.setTimes(T);
  }

  /** Queueing delay (s) along a route now: time on its links beyond normal driving. */
  private routeDelay(route: number[]): number {
    const T = this.linkTime, free = this.router.freeTime;
    let d = 0;
    for (const l of route) { const x = T[l] - free[l] - DELAY_SLACK; if (x > 0) d += x; }
    return d;
  }

  /** Time (s) each link takes at the moment, as measured (normal speeds until traffic has run a while). */
  linkTimes(): Float64Array { return this.linkTime; }

  /**
   * The link times have changed since this ordinary driver's route was
   * chosen: some look for a way round a queue, and take it when it is
   * clearly quicker (not to swap one queue for another on a whim).
   */
  private replan(v: Vehicle): void {
    v.routeVer = this.router.version;
    if (v.siren || v.flee || v.chase || v.trip || v.dest >= 0 || v.held || v.look) return;
    const dest = v.route[v.route.length - 1];
    if (v.link === dest || this.rnd() >= REPLAN_SHARE) return;
    const alt = this.router.route(v.link, dest);
    if (!alt || alt.length === v.route.length - v.ri && alt.every((l, k) => l === v.route[v.ri + k])) return;
    const now = this.router.routeTime(v.route, v.ri), then = this.router.routeTime(alt);
    if (now - then < Math.max(30, 0.2 * now) || this.turnsBack(alt, 0)) return;
    v.route = [...v.route.slice(0, v.ri), ...alt];
  }

  /** Vehicles entering per second (all road ends together). */
  get spawnRate(): number { return (this.entryTotal / 3600) * this.density; }

  // ---- driving --------------------------------------------------------------------------------------

  private decide(v: Vehicle): void {
    if (v.held) { v.acc = v.v > 0 ? -Math.min(v.p.brake, v.v / SIM_DT) : 0; return; }
    const { links, paths } = this.graph;
    const p = v.p;
    const len = this.trackLen[v.track];
    let limit = v.onPath ? this.pathSpeed[v.path] : this.linkSpeed[v.link];
    // The end of a slip road is an acceleration lane: speed up to join the faster road.
    if (!v.onPath && v.next >= 0 && this.linkRamp[v.link] && len - v.s < 250) limit = Math.max(limit, this.pathSpeed[v.next]);
    let v0 = Math.max(1, Math.min(limit * v.speedFactor, p.maxSpeed));
    // On blue lights: a little over the limit, traffic permitting (well over it, chasing).
    if (v.siren) v0 = Math.min(p.maxSpeed, limit * (v.chase ? 1.45 : 1.25) + (v.chase ? 5 : 3), v.yieldSpeed || Infinity);
    // Fleeing: as fast as the car and the road allow.
    if (v.flee) v0 = Math.min(p.maxSpeed, limit * 1.45 + 5);
    if (v.cap < v0) v0 = Math.max(0.05, v.cap);
    // Making way for an emergency vehicle: pulled over (or moved apart) and slowed.
    if (v.yieldTo) {
      if (v.yieldUntil < this.time) { v.yieldTo = 0; v.shiftTo = 0; }
      else v0 = Math.max(0.5, Math.min(v0, v.yieldSpeed));
    }
    const brakeDist = (v.v * v.v) / (2 * p.brake);
    const look = Math.max(50, brakeDist * 1.5 + 30);

    // Leader (an emergency vehicle passes those making way for it).
    let gap = Infinity, vl = 0;
    if (v.siren && !v.out) ({ gap, vl } = this.sirenLeader(v, look));
    else if (!v.out) { this.leaderInto(v, look); gap = this.lGap; vl = this.lV; }
    let acc = idm(v.v, v0, gap, v.v - vl, p);
    // Tailgating (fleeing): one turning off ahead is still in the way until the two movements part.
    if (v.flee && !v.out) {
      const sg = this.turningOffGap(v);
      if (sg) acc = Math.min(acc, idm(v.v, v0, Math.max(0.1, sg.gap), v.v - sg.vl, p));
    }
    // Out in the oncoming lane: get past, pull back in, or drop back.
    if (v.out) acc = Math.min(acc, this.overtaking(v, v0));
    // An overtaker in the way (coming towards it, or waiting to pull in ahead of it): stop short of it.
    if (v.stopUntil >= this.time) acc = Math.min(acc, idm(v.v, v0, Math.max(0.1, v.stopGap), v.v, p));
    // A coned-off lane or a stop line ahead: a stationary obstruction.
    if (this.closures.size) {
      const g = this.closureGap(v, look);
      if (g < Infinity) acc = Math.min(acc, idm(v.v, v0, Math.max(0.01, g), v.v, p));
    }

    // Let in a vehicle alongside that is waiting to move into our lane.
    const lanes = this.linkLanes[v.link];
    if (!v.onPath && !v.siren && lanes > 1) {
      for (let side = 0, adj = v.lane - 1; side < 2; side++, adj = v.lane + 1) {
        // (Only a lane where someone wants to change lanes can hold one wanting ours.)
        if (adj < 0 || adj >= lanes || !this.wanting[this.laneBase[v.link] + adj]) continue;
        const o = this.leadIn(v, adj);
        // (Alongside it, braking can't make room: drive on past and let the next driver make the gap.)
        if (!o || o.wantLane !== v.lane || o.s - v.s > 40 || o.s - o.p.length - v.s < 1) continue;
        const coop = idm(v.v, v0, Math.max(0.5, o.s - o.p.length - v.s), v.v - o.v, p);
        acc = Math.min(acc, Math.max(-p.brake, coop));
      }
    }

    // Merging: follow whoever reaches the shared lane first.
    const mp = v.onPath ? v.path : v.next;
    if (mp >= 0 && this.mergeCount[mp]) {
      const myRest = v.onPath ? len - v.s : len - v.s + this.trackLen[this.pathBase + mp];
      if (myRest < look) {
        // Joining traffic lines itself up behind the traffic it is joining (as on
        // an acceleration lane); traffic with priority only follows joiners that
        // have committed.
        const joining = !v.onPath && links[v.link].yields;
        // Lining up to merge, drivers close up to about half their usual gap.
        if (this.mergeGap(v, mp, myRest, joining)) acc = Math.min(acc, idm(v.v, v0, this.mGap, v.v - this.mV, joining ? this.closeUp(p) : p));
      }
    }

    // Curves and lower limits ahead.
    if (!v.onPath) {
      const caps = this.linkCaps[v.link];
      for (let k = 0; k < caps.length; k += 2) {
        const d = caps[k] - v.s;
        if (d < 0) continue;
        if (d > look) break;
        acc = Math.min(acc, approach(v.v, caps[k + 1] * v.speedFactor, d));
      }
      if (v.next >= 0) acc = Math.min(acc, approach(v.v, this.pathSpeed[v.next] * v.speedFactor, len - v.s));
      // On blue lights through a red light or a give-way line: slow right down first.
      if ((v.siren || v.flee) && v.next >= 0 && (this.linkSignal[v.link] === RED || this.linkSignal[v.link] === AMBER || links[v.link].yields)) {
        acc = Math.min(acc, approach(v.v, v.flee ? 9 : 6, len - v.s));
      }
      // Going to an incident: stop there.
      if (v.dest >= 0 && v.ri >= v.route.length - 1) {
        const d = v.dest - v.s;
        acc = Math.min(acc, idm(v.v, v0, Math.max(0.01, d), v.v, p));
        if ((d < 4 && v.v < 1) || (v.wait > 4 && d < 90)) v.reached = true;
      }
      const z = this.zones.get(v.link);
      if (z) {
        for (let k = 0; k < z.length; k += ZONE) {
          if (v.s > z[k + 1] || z[k] - v.s > look) continue;
          acc = Math.min(acc, approach(v.v, z[k + 2], Math.max(0, z[k] - v.s)));
        }
      }
    } else {
      const P = paths[v.path];
      acc = Math.min(acc, approach(v.v, links[P.to].speed * v.speedFactor, len - v.s));
    }

    // A reservation only holds while the vehicle is actually driving in: one
    // that has come to a halt (blocked ahead) asks again, so it doesn't hold
    // up crossing traffic for nothing.
    if (v.committed && v.v < 0.5) { v.committed = false; this.pathReserve[v.next]--; }

    // Junction entry: stop at the line unless it is our turn.
    if (!v.onPath && !v.committed) {
      const dEnd = len - v.s;
      const leaving = v.next < 0 && v.ri >= v.route.length - 1;
      if (!leaving && dEnd < look) {
        const rightLane = v.next >= 0 && paths[v.next].fromLane === v.lane;
        this.mergeBlock = null;
        if (rightLane && this.mayEnter(v, dEnd)) {
          // (On blue lights: claim the junction early, so others wait.)
          if (dEnd < (v.siren || v.flee ? Math.max(40, brakeDist + 10) : brakeDist + 3)) {
            this.commit(v);
            // Fleeing through a red light or a give-way line.
            if (v.flee && (this.linkSignal[v.link] === RED || this.linkSignal[v.link] === AMBER || links[v.link].yields)) v.risky++;
          }
        } else {
          const mb = rightLane ? (this.mergeBlock as { d: number; v: number } | null) : null;
          if (mb && dEnd > brakeDist + 10) {
            // Joining a moving stream with no gap yet: ease off to slot in
            // behind the traffic there (as drivers do on a slip road) rather
            // than brake for the line; the gap is looked for again every step.
            const myRest = dEnd + paths[v.next].length;
            const vT = Math.max(4, myRest / (mb.d / Math.max(mb.v, 1) + 1.5));
            acc = Math.min(acc, Math.max(-2, (vT - v.v) / 2));
          } else {
            acc = Math.min(acc, idm(v.v, v0, Math.max(0.01, dEnd - 0.5), v.v, p));
          }
        }
        if (!rightLane && dEnd < 15) v.wrongLane += SIM_DT; else v.wrongLane = 0;
        if (v.wrongLane > 6) this.reroute(v, true);
      }
    }
    v.acc = Math.max(-9, acc);
  }

  /** Result of mergeGap. */
  private mGap = 0;
  private mV = 0;

  /**
   * The nearest vehicle that will be ahead of us where our movement merges
   * with others: false if none, else its gap and speed in mGap / mV.
   */
  private mergeGap(v: Vehicle, path: number, myRest: number, all = false): boolean {
    const { paths } = this.graph;
    let found = false, bestGap = 0, bestV = 0;
    const qs = this.mergeWith[path];
    for (let c = 0; c < qs.length; c++) {
      const q = qs[c];
      const Q = paths[q];
      const T = this.trackVeh[this.pathBase + q];
      for (let k = 0; k < T.length; k++) {
        const o = T[k], rest = Q.length - o.s;
        if (o === v || rest > myRest || (rest === myRest && o.id > v.id)) continue;
        const gap = myRest - rest - o.p.length;
        if (!found || gap < bestGap) { found = true; bestGap = gap; bestV = o.v; }
      }
      if (all || this.pathReserve[q] > 0) {
        const lt = this.laneBase[Q.from] + Q.fromLane;
        const L = this.trackVeh[lt];
        for (let k = L.length - 1; k >= 0 && k >= L.length - (all ? 6 : 3); k--) {
          const w = L[k];
          if (!((all || w.committed) && w.next === q)) continue;
          const rest = this.trackLen[lt] - w.s + Q.length;
          if (w === v || rest > myRest || (rest === myRest && w.id > v.id)) continue;
          const gap = myRest - rest - w.p.length;
          if (!found || gap < bestGap) { found = true; bestGap = gap; bestV = w.v; }
        }
      }
    }
    this.mGap = bestGap; this.mV = bestV;
    return found;
  }

  /**
   * The nearest vehicle just into another movement from the same lane (one
   * turning off where we go on): for the first metres the two movements
   * share the road. Null: none.
   */
  private turningOffGap(v: Vehicle): { gap: number; vl: number } | null {
    const { links, paths } = this.graph;
    const mine = v.onPath ? v.path : v.next;
    if (mine < 0) return null;
    const M = paths[mine], base = v.onPath ? -v.s : this.trackLen[v.track] - v.s;
    if (base > 40) return null;
    let best: { gap: number; vl: number } | null = null;
    for (const pi of links[M.from].paths) {
      if (pi === mine || paths[pi].fromLane !== M.fromLane) continue;
      for (const o of this.trackVeh[this.pathBase + pi]) {
        if (o.s > 15 || base + o.s < 0) continue;
        const gap = base + o.s - o.p.length;
        if (!best || gap < best.gap) best = { gap, vl: o.v };
      }
    }
    return best;
  }

  /** Result of leaderInto. */
  private lGap = Infinity;
  private lV = 0;

  /**
   * As leader, without allocating: sets lGap / lV. The walk ahead is `ahead`
   * written out (this runs for every vehicle every step).
   */
  private leaderInto(v: Vehicle, maxDist: number): void {
    const list = this.trackVeh[v.track];
    for (let k = v.idx + 1; k < list.length; k++) { const l = list[k]; if (!l.out) { this.lGap = l.s - l.p.length - v.s; this.lV = l.v; return; } }
    this.lGap = Infinity; this.lV = 0;
    const { paths } = this.graph;
    let d = this.trackLen[v.track] - v.s;
    let path = v.onPath ? -1 : v.next;
    let link = v.onPath ? paths[v.path].to : -1, lane = v.onPath ? paths[v.path].toLane : -1;
    let ri = v.onPath ? v.ri + 1 : v.ri;
    for (let n = 0; n < 12 && d <= maxDist; n++) {
      let t: number;
      if (path >= 0) t = this.pathBase + path;
      else if (link >= 0) t = this.laneBase[link] + lane;
      else return;
      const L = this.trackVeh[t];
      for (let k = 0; k < L.length; k++) {
        const o = L[k];
        if (o.out) continue;
        this.lGap = d + o.s - o.p.length; this.lV = o.v;
        return;
      }
      if (path >= 0) {
        d += this.trackLen[t];
        link = paths[path].to; lane = paths[path].toLane; ri++;
        path = -1;
      } else {
        d += this.trackLen[t];
        path = ri < v.route.length - 1 ? this.pathFor(link, lane, v.route[ri + 1]) : -1;
        if (path < 0) return;
        link = -1;
      }
    }
  }

  /** Set a vehicle's wanted lane, keeping the per-track count of vehicles wanting one. */
  private want(v: Vehicle, lane: number): void {
    if (v.wantLane >= 0) this.wanting[v.track]--;
    v.wantLane = lane;
    if (lane >= 0) this.wanting[v.track]++;
  }

  /** Debug: the per-track counts agree with the vehicles (tests). */
  checkWanting(): boolean {
    const n = new Int32Array(this.wanting.length);
    for (const v of this.vehicles) if (v.wantLane >= 0) n[v.track]++;
    return n.every((x, i) => x === this.wanting[i]);
  }

  /** The vehicle ahead of v in another lane of its link (as neighbours().lead). */
  private leadIn(v: Vehicle, lane: number): Vehicle | null {
    const L = this.trackVeh[this.laneBase[v.link] + lane];
    let lo = 0, hi = L.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (L[m].s < v.s) lo = m + 1; else hi = m; }
    if (lo < L.length && L[lo] === v) lo++;
    return lo < L.length ? L[lo] : null;
  }

  /** Gap to the vehicle ahead along the vehicle's own lane and planned movement. */
  private leader(v: Vehicle, maxDist: number): { gap: number; vl: number } {
    const list = this.trackVeh[v.track];
    // (Not one out in the oncoming lane, overtaking.)
    for (let k = v.idx + 1; k < list.length; k++) { const l = list[k]; if (!l.out) return { gap: l.s - l.p.length - v.s, vl: l.v }; }
    let gap = Infinity, vl = 0;
    this.ahead(v, maxDist, (t, d) => {
      for (const o of this.trackVeh[t]) {
        if (o.out) continue;
        gap = d + o.s - o.p.length;
        vl = o.v;
        return true;
      }
      return false;
    });
    return { gap, vl };
  }

  /**
   * Visit the tracks ahead of a vehicle along its route (the junction
   * movement, the lane it leads into, the next movement, …) with the distance
   * from the vehicle to the start of each, until `visit` returns true or the
   * distance passes `maxDist`.
   */
  private ahead(v: Vehicle, maxDist: number, visit: (track: number, d: number) => boolean): void {
    const { paths } = this.graph;
    let d = this.trackLen[v.track] - v.s;
    let path = v.onPath ? -1 : v.next;
    let link = v.onPath ? paths[v.path].to : -1, lane = v.onPath ? paths[v.path].toLane : -1;
    let ri = v.onPath ? v.ri + 1 : v.ri;
    for (let n = 0; n < 12 && d <= maxDist; n++) {
      if (path >= 0) {
        if (visit(this.pathBase + path, d)) return;
        d += this.paths(path).length;
        link = paths[path].to; lane = paths[path].toLane; ri++;
        path = -1;
      } else if (link >= 0) {
        const t = this.laneBase[link] + lane;
        if (visit(t, d)) return;
        d += this.trackLen[t];
        path = ri < v.route.length - 1 ? this.pathFor(link, lane, v.route[ri + 1]) : -1;
        if (path < 0) return;
        link = -1;
      } else return;
    }
  }

  private paths(i: number) { return this.graph.paths[i]; }

  /** The movement from a lane of a link towards the next link, from the nearest lane that has one. */
  private pathFor(link: number, lane: number, target: number): number {
    let best = -1, bestD = Infinity;
    const { links, paths } = this.graph;
    for (const pi of links[link].paths) {
      const P = paths[pi];
      if (P.to !== target) continue;
      const d = Math.abs(P.fromLane - lane);
      if (d < bestD) { bestD = d; best = pi; }
    }
    return best;
  }


  /** May this vehicle drive into its planned junction movement now? */
  private mayEnter(v: Vehicle, dEnd: number): boolean {
    const { paths, links } = this.graph;
    this.mergeBlock = null;
    if (v.siren || v.flee) return this.sirenMayEnter(v, dEnd);
    const P = paths[v.next];
    const sig = this.linkSignal[P.from];
    if (sig === RED) {
      // A right-turner waiting at the line for oncoming traffic clears the
      // junction as the lights change, as drivers do.
      const clearing = P.turn === 'right' && dEnd < 3 && this.time - this.linkRedSince[P.from] < 2.5;
      if (!clearing) return false;
    }
    if (sig === AMBER && dEnd > (v.v * v.v) / (2 * v.p.brake * 1.3) + 1) return false;
    // Don't block the junction: where other movements cross ours, the exit needs room.
    if (this.crossed[P.id] && !this.exitHasRoom(v, P)) return false;
    const myRank = this.pathRank[P.id];
    const qs = this.pathConflicts[P.id], at = this.pathConflictAt[P.id];
    const myRest = dEnd + P.length; // our distance to where a merge happens
    for (let c = 0; c < qs.length; c++) {
      const q = qs[c];
      const Q = paths[q];
      const merge = Q.to === P.to && Q.toLane === P.toLane;
      const lt = this.laneBase[Q.from] + Q.fromLane;
      const L = this.trackVeh[lt];
      if (merge) {
        // Merging: fine behind anyone who will be ahead of us with room to spare (zip merge).
        // (with a gap that suits the speed we'll be doing).
        // Otherwise judged by the gap: room to follow one ahead, room in front of one behind.
        const T = this.trackVeh[this.pathBase + q];
        for (let k = 0; k < T.length; k++) { const o = T[k]; if (!this.behindOk(v, myRest, Q.length - o.s, o)) return this.joinBehind(Q.length - o.s, o); }
        if (this.pathReserve[q] > 0) {
          for (let k = L.length - 1; k >= 0 && k >= L.length - 3; k--) {
            const w = L[k];
            if (w.committed && w.next === q && !this.behindOk(v, myRest, this.trackLen[lt] - w.s + Q.length, w)) return this.joinBehind(this.trackLen[lt] - w.s + Q.length, w);
          }
        }
      } else {
        if (this.pathReserve[q] > 0) return false;
        // Someone in that movement who hasn't yet cleared the point where we'd meet.
        for (const o of this.trackVeh[this.pathBase + q]) if (o.s - o.p.length < at[c] + 1) return false;
      }
      if (this.pathRank[q] <= myRank) continue;
      const qSig = this.linkSignal[Q.from];
      if (qSig === RED) continue;
      for (let k = L.length - 1; k >= 0 && k >= L.length - 4; k--) {
        const w = L[k];
        const d = this.trackLen[lt] - w.s;
        if (d > 200) break;
        if (w.next === q && this.threat(v, myRest, Q, qSig, merge, w, d)) return merge ? this.joinBehind(d + Q.length, w) : false;
      }
      // Real roads are often cut into very short pieces: look further back, at
      // traffic heading into the approach that will carry on into our way.
      if (this.trackLen[lt] < 80) {
        for (const fi of this.feeders[lt]) {
          const F = paths[fi];
          const base = F.length + this.trackLen[lt];
          for (const w of this.trackVeh[this.pathBase + fi]) {
            // On the movement into the approach: the link after it on its route is the approach, then ours.
            if (w.route[w.ri + 2] === Q.to && this.threat(v, myRest, Q, qSig, merge, w, base - w.s)) return merge ? this.joinBehind(base - w.s + Q.length, w) : false;
          }
          // Traffic still to join a roundabout at an earlier entry gives way there itself.
          if (links[Q.from].ring && links[F.from].yields) continue;
          const ft = this.laneBase[F.from] + F.fromLane;
          const FL = this.trackVeh[ft];
          for (let k = FL.length - 1; k >= 0 && k >= FL.length - 2; k--) {
            const w = FL[k];
            const d = this.trackLen[ft] - w.s + base;
            if (d > 150) break;
            if (w.next === fi && w.route[w.ri + 2] === Q.to && this.threat(v, myRest, Q, qSig, merge, w, d)) return merge ? this.joinBehind(d + Q.length, w) : false;
          }
        }
      }
    }
    return true;
  }

  /** Held back only by traffic we are joining: remember it (see decide). Always false. */
  private joinBehind(dW: number, w: Vehicle): boolean {
    if (w.v >= 1.5 && (!this.mergeBlock || dW / w.v > this.mergeBlock.d / this.mergeBlock.v)) this.mergeBlock = { d: dW, v: w.v };
    return false;
  }

  /**
   * Merging: fine behind `o` (`rest` metres from the merge) if it will be
   * ahead of us with room to spare (zip merge, with a gap that suits the
   * speed we'll be doing), or it is moving and joining now won't cut it up.
   */
  private behindOk(v: Vehicle, myRest: number, rest: number, o: Vehicle): boolean {
    return rest + o.p.length + v.p.minGap + Math.max(v.v, o.v) * 0.6
        + Math.max(0, v.v - o.v) ** 2 / (2 * v.p.brake) <= myRest
      || (o.v >= 1.5 && !this.mergeThreat(v, myRest, o, rest));
  }

  /** Is `w` (`d` metres from the line of movement Q, which has priority over ours) a reason to wait? */
  private threat(v: Vehicle, myRest: number, Q: SimPath, qSig: number, merge: boolean, w: Vehicle, d: number): boolean {
    // Traffic facing amber that can stop, will.
    if (qSig === AMBER && d > (w.v * w.v) / (2 * w.p.brake * 1.3) + 1) return false;
    // Courtesy: after waiting a while, pull out in front of slow traffic
    // that can comfortably stop for us (it sees us and waits).
    // (Not on a roundabout: circulating traffic keeps its priority.)
    const ring = this.graph.links[Q.from].ring;
    if (v.wait > 6 && w.v < 6 && !ring && d > (w.v * w.v) / (2 * w.p.brake) + w.p.minGap + 2) return false;
    // ...except, after a long wait, from one crawling round a jammed ring
    // (someone lets you in), so an entry is never shut out for good.
    if (ring && v.wait > 25 && w.v < 3 && w.v > 0.3 && d > (w.v * w.v) / (2 * w.p.brake) + w.p.minGap + 4) return false;
    // A vehicle that has been waiting at its line for a while to cross isn't about
    // to go; one waiting to merge wants the same room we do, and goes first.
    // (On a roundabout, anyone queued on the ring just short of the entry keeps
    // their priority: a long lorry stopped a few metres back used to be cut up
    // by every joining car, and waited there for good while the ring jammed.)
    if (w.v < 1.5) return d < (ring ? 4 + w.p.minGap * 2 : 3) && (merge || w.wait < 2);
    // Joining a moving stream: fit into a gap rather than wait for an empty road.
    return merge ? this.mergeThreat(v, myRest, w, d + Q.length) : d / w.v < 4.5;
  }

  /**
   * Would joining the lane now cut up `w`, who is heading for the same lane
   * (`dW` metres from where the two meet)? The joining driver works out when
   * they will reach that point, accelerating as they go, and where `w` will be
   * by then: in front with room to follow, or behind with enough room to ease
   * off gently (as drivers on a main road do for joining traffic). This is
   * how drivers merge onto a busy motorway or roundabout at speed, instead of
   * stopping until the road is empty.
   */
  private mergeThreat(v: Vehicle, myRest: number, w: Vehicle, dW: number): boolean {
    const P = this.graph.paths[v.next];
    const vMax = Math.max(4, Math.min(this.graph.links[P.to].speed * v.speedFactor, v.p.maxSpeed, this.pathSpeed[P.id] * 1.3));
    const a = v.p.accel;
    let t: number, vm: number;
    const tFull = Math.max(0, (vMax - v.v) / a);
    const sFull = v.v * tFull + 0.5 * a * tFull * tFull;
    if (v.v >= vMax) { vm = v.v; t = myRest / Math.max(vm, 0.5); }
    else if (sFull >= myRest) { t = (-v.v + Math.sqrt(v.v * v.v + 2 * a * myRest)) / a; vm = v.v + a * t; }
    else { t = tFull + (myRest - sFull) / vMax; vm = vMax; }
    // Where w will be by then: heading for the pace of the way it is going
    // (no faster than its movement into the shared lane or that lane itself:
    // traffic slows for a roundabout), speeding up or easing off as it goes.
    const { links } = this.graph;
    let wPace = Math.min(links[w.onPath ? this.graph.paths[w.path].to : w.link].speed, links[P.to].speed);
    if (!w.onPath && w.next >= 0) wPace = Math.min(wPace, this.pathSpeed[w.next]);
    wPace = Math.min(wPace * w.speedFactor, w.p.maxSpeed);
    const rate = wPace >= w.v ? w.p.accel : -1.5;
    const tw = Math.min(t, (wPace - w.v) / rate);
    const wTravel = Math.max(0, w.v * tw + 0.5 * rate * tw * tw) + wPace * (t - tw);
    const wv = w.v + rate * tw;
    const wAt = dW - wTravel; // how far short of the meeting point w will be when we get there
    // Whoever is nearer the meeting point goes first (that is also who follows
    // whom once both are committed), so the timing has to agree with it.
    if (dW <= myRest) {
      // It goes first: fine if it is already a length clear of us and will be
      // clear ahead with room to follow.
      return myRest - dW - w.p.length < 1 || wAt > 0 || -wAt - w.p.length < v.p.minGap + 0.3 * vm;
    }
    if (wAt <= 0) return true; // further back but faster: let it by first
    const gapBack = wAt - v.p.length;
    const safe = w.p.minGap + 0.5 * wv;
    if (gapBack < safe) return true;
    const closing = wv - vm;
    if (closing <= 0) return false;
    // Braking w would need to keep a safe gap behind us.
    return (closing * closing) / (2 * (gapBack - safe + 1)) > 2;
  }

  /**
   * Is there room beyond the junction for this vehicle, counting the vehicles
   * already on their way into the exit lane? Follows the route across very
   * short links, so a vehicle doesn't stop half-way through a junction.
   */
  private exitHasRoom(v: Vehicle, P: { to: number; toLane: number }): boolean {
    const need = v.p.length + 2;
    const first = this.laneBase[P.to] + P.toLane;
    let room = 0;
    for (const pi of this.feeders[first]) {
      for (const o of this.trackVeh[this.pathBase + pi]) if (o !== v) room -= o.p.length + o.p.minGap;
      if (this.pathReserve[pi] > 0) room -= 7 * (this.pathReserve[pi] - (v.committed && v.next === pi ? 1 : 0));
    }
    // Walk the exit lane and what follows it on the route.
    let link = P.to, lane = P.toLane, ri = v.ri + 1;
    for (let n = 0; n < 6; n++) {
      const t = this.laneBase[link] + lane;
      const L = this.trackVeh[t];
      if (L.length) {
        // A moving queue makes room, unless its head is about to stop at its
        // own line (on a very short link it can't take us as well).
        const o = L[0], pull = o.committed || o.next < 0 ? 20 : Math.max(0, this.trackLen[t] - o.s - 1);
        room += o.s - o.p.length + Math.min(pull, o.v * 3);
        return room >= need;
      }
      room += this.trackLen[t];
      if (room >= need + 10) return true;
      if (ri >= v.route.length - 1) return true;
      const pi = this.pathFor(link, lane, v.route[ri + 1]);
      if (pi < 0) return true;
      const on = this.trackVeh[this.pathBase + pi];
      if (on.length) { room += on[0].s - on[0].p.length; return room >= need; }
      room += this.paths(pi).length;
      link = this.paths(pi).to; lane = this.paths(pi).toLane; ri++;
    }
    return room >= need;
  }

  private commit(v: Vehicle): void {
    v.committed = true;
    this.pathReserve[v.next]++;
  }

  /** Move on to the next track(s) when the end of the current one is passed. Returns true when the vehicle left. */
  private advanceTracks(v: Vehicle): boolean {
    const { paths } = this.graph;
    for (let guard = 0; guard < 4 && v.s >= this.trackLen[v.track]; guard++) {
      const over = v.s - this.trackLen[v.track];
      if (!v.onPath) {
        if (v.held) { v.s = this.trackLen[v.track] - 0.01; v.v = 0; return false; }
        if (v.next < 0) {
          if (v.dest >= 0) { v.s = this.trackLen[v.track] - 0.01; v.v = 0; v.reached = true; return false; }
          if (v.ri >= v.route.length - 1) { if (!v.look) this.counters.arrived++; this.outCount[v.link]++; return true; }
          v.s = this.trackLen[v.track]; v.v = 0; return false;
        }
        if (!v.committed) {
          if (paths[v.next].fromLane !== v.lane || !this.mayEnter(v, 0)) { v.s = this.trackLen[v.track] - 0.01; v.v = 0; return false; }
          this.commit(v);
        }
        this.pathReserve[v.next]--;
        this.outCount[v.link]++;
        v.committed = false;
        // Out overtaking: carries on over a junction it can go straight over on the major road.
        if (v.out && !this.passThrough(v.next)) { v.out = 0; v.outAbort = false; v.shiftTo = 0; }
        this.want(v, -1);
        this.moveTo(v, this.pathBase + v.next, over);
        v.onPath = true;
        v.path = v.next;
        v.lat = 0;
      } else {
        const P = paths[v.path];
        this.moveTo(v, this.laneBase[P.to] + P.toLane, over);
        v.onPath = false;
        v.link = P.to;
        v.lane = P.toLane;
        v.ri++;
        if (v.route[v.ri] !== P.to) { v.route = [...v.route.slice(0, v.ri), P.to]; } // re-routed on the way
        if (v.out) v.shiftTo = -this.graph.links[P.to].spec.width / 2;
        if (v.routeVer !== this.router.version) this.replan(v);
        this.planNext(v);
        if (v.next < 0 && v.ri < v.route.length - 1) this.reroute(v, false);
      }
    }
    return false;
  }

  /** Pick the movement at the end of the current link that follows the route, from the nearest lane. */
  private planNext(v: Vehicle): void {
    v.next = v.ri >= v.route.length - 1 ? -1 : this.pathFor(v.link, v.lane, v.route[v.ri + 1]);
  }

  /**
   * Find a new way to the destination. With `fromLane`, only movements
   * possible from the current lane count (the vehicle missed its lane).
   */
  private reroute(v: Vehicle, fromLane: boolean): void {
    const { links, paths } = this.graph;
    const dest = v.route[v.route.length - 1];
    let best: number[] | null = null, bestCost = Infinity;
    for (const pi of links[v.link].paths) {
      const P = paths[pi];
      if (fromLane && P.fromLane !== v.lane) continue;
      const r = P.to === dest ? [dest] : this.router.route(P.to, dest);
      if (!r) continue;
      const c = P.to === dest ? 0 : this.router.cost(P.to, dest);
      if (c < bestCost) { bestCost = c; best = r; }
    }
    if (!best && fromLane) {
      // No way on to the destination from here: leave the network by any exit from this lane.
      for (const pi of links[v.link].paths) if (paths[pi].fromLane === v.lane) { best = [paths[pi].to]; break; }
      if (best) {
        const r = this.exitRouteFrom(best[0], v.kind);
        if (r) best = r;
      }
    }
    v.wrongLane = 0;
    if (!best) return;
    v.route = [...v.route.slice(0, v.ri + 1), ...best];
    this.planNext(v);
  }

  private exitRouteFrom(link: number, kind?: VehicleKind): number[] | null {
    for (let k = 0; k < 6; k++) {
      const x = this.pickExit(kind);
      if (x === undefined) return null;
      const r = x === link ? [link] : this.router.route(link, x);
      if (r) return r;
    }
    return null;
  }

  private tryLaneChange(v: Vehicle): void {
    if (v.onPath || v.committed || v.held) return;
    const A = this.graph.links[v.link];
    if (v.flee) { this.fleeLaneChange(v, A); return; }
    if (A.lanes < 2) return;
    const dEnd = A.length - v.s;
    if (dEnd < 3 || v.s < v.p.length + 2) return; // fully on the link first
    const { paths } = this.graph;
    if (v.siren) {
      // On blue lights: the lane the route needs near the end, otherwise the offside lane.
      const need = v.next >= 0 ? paths[v.next].fromLane : -1;
      const want = need >= 0 && (dEnd < 300 || v.dest >= 0) ? need : A.lanes - 1;
      if (want !== v.lane) this.changeLane(v, v.lane + Math.sign(want - v.lane), true, dEnd);
      return;
    }
    // An obstruction ahead in this lane (a breakdown, a crash): get out of the lane.
    const blocked = this.anyBlocks ? this.blockedAhead(v.track, v.s) : Infinity;
    if (blocked < Math.max(250, v.v * 12)) {
      const open = (l: number) => this.blockedAhead(this.laneBase[v.link] + l, v.s - 30) > 250;
      let options = [v.lane + 1, v.lane - 1].filter((l) => l >= 0 && l < A.lanes && open(l));
      if (!options.length) {
        // Both neighbours blocked too (several lanes coned off): move a lane towards the nearest open one.
        let best = -1;
        for (let l = 0; l < A.lanes; l++) if (l !== v.lane && open(l) && (best < 0 || Math.abs(l - v.lane) < Math.abs(best - v.lane))) best = l;
        if (best >= 0) options = [v.lane + Math.sign(best - v.lane)];
      }
      for (const lane of options) {
        if (this.changeLane(v, lane, true, Math.min(dEnd, Math.max(5, blocked)))) return;
      }
      this.want(v, options[0] ?? -1);
      // (No lane open at all, e.g. inside a closed road it entered before it closed: drive on as usual.)
      if (options.length) return;
    }
    const need = v.next >= 0 ? paths[v.next].fromLane : -1;
    if (need >= 0 && need !== v.lane) {
      const target = v.lane + Math.sign(need - v.lane);
      // Not into a lane that is blocked further on: wait until past the obstruction.
      if (this.anyBlocks && this.blockedAhead(this.laneBase[v.link] + target, v.s) < Infinity) { this.want(v, -1); return; }
      this.want(v, this.changeLane(v, target, true, dEnd) || dEnd > 120 ? -1 : target);
      return;
    }
    this.want(v, -1);
    if (dEnd < 25) return;
    // Making way for an emergency vehicle: stay put.
    if (v.yieldTo) return;
    const v0 = Math.min(A.speed * v.speedFactor, v.p.maxSpeed);
    const here = this.neighbours(v, v.lane);
    const accHere = idm(v.v, v0, here.gap, v.v - here.vl, v.p);
    const usable = (lane: number) => dEnd > 400 || v.ri >= v.route.length - 1
      || A.paths.some((pi) => paths[pi].fromLane === lane && paths[pi].to === v.route[v.ri + 1]);
    // Courtesy: on the main road, move out a lane, if it is safe and not much slower
    // there, for traffic joining ahead that would reach the merge about when we do,
    // so it can join without stopping.
    const horizon = Math.max(300, v.v * 12);
    const joinsAhead = (lane: number) => {
      if (A.yields || dEnd > horizon || v.ri >= v.route.length - 1) return false;
      const pi = this.pathFor(v.link, lane, v.route[v.ri + 1]);
      return pi >= 0 && paths[pi].fromLane === lane && this.joinerConflict(v, pi, dEnd + paths[pi].length);
    };
    if (v.lane + 1 < A.lanes && usable(v.lane + 1) && joinsAhead(v.lane)) {
      const nb = this.neighbours(v, v.lane + 1);
      if (idm(v.v, v0, nb.gap, v.v - nb.vl, v.p) > accHere - 1.5 && this.changeLane(v, v.lane + 1, false, dEnd)) return;
    }
    if (dEnd < 60) return;
    // Discretionary: overtake to the right when held up, move back left when there's room.
    for (const dir of [-1, 1]) {
      const lane = v.lane + dir;
      if (lane < 0 || lane >= A.lanes || !usable(lane)) continue;
      if (this.anyBlocks && this.blockedAhead(this.laneBase[v.link] + lane, v.s - 10) < 400) continue;
      // Not back into a lane that traffic is joining just ahead.
      if (dir === -1 && joinsAhead(lane)) continue;
      // Only overtake a vehicle that is slower than we want to go (not one that has
      // just pulled in ahead after overtaking us and is drawing away).
      if (dir === 1 && (!here.lead || here.vl > Math.min(v0 * 0.9, v.v + 0.5))) continue;
      const nb = this.neighbours(v, lane);
      const accThere = idm(v.v, v0, nb.gap, v.v - nb.vl, v.p);
      const gain = accThere - accHere;
      // Keep left unless overtaking.
      if (dir === -1 ? gain > -0.1 : gain > 0.5 && v.v < v0 * 0.92) {
        if (this.changeLane(v, lane, false, dEnd)) return;
      }
    }
  }

  /**
   * Will traffic joining where a movement merges (a slip road, a merging
   * lane) get there about when this vehicle does, `myRest` metres away?
   */
  private joinerConflict(v: Vehicle, path: number, myRest: number): boolean {
    const { paths } = this.graph;
    const tMe = myRest / Math.max(v.v, 4);
    const near = (rest: number, speed: number) => Math.abs(rest / Math.max(speed, 4) - tMe) < 4;
    for (const q of this.mergeWith[path]) {
      const Q = paths[q];
      for (const o of this.trackVeh[this.pathBase + q]) if (near(Q.length - o.s, o.v)) return true;
      const lt = this.laneBase[Q.from] + Q.fromLane;
      const L = this.trackVeh[lt];
      for (let k = L.length - 1; k >= 0 && k >= L.length - 4; k--) {
        const w = L[k];
        const rest = this.trackLen[lt] - w.s + Q.length;
        if (rest > 500) break;
        if (w.next === q && near(rest, w.v)) return true;
      }
    }
    return false;
  }

  private closeUpCache = new Map<VehicleParams, VehicleParams>();
  /** The same driver lining up to merge: half the usual time gap. */
  private closeUp(p: VehicleParams): VehicleParams {
    let c = this.closeUpCache.get(p);
    if (!c) { c = { ...p, headway: p.headway * 0.5 }; this.closeUpCache.set(p, c); }
    return c;
  }

  /** Leader and follower around a vehicle's position in a lane of its link. */
  private neighbours(v: Vehicle, lane: number): { gap: number; vl: number; lead: Vehicle | null; follower: Vehicle | null; gapBack: number } {
    const L = this.trackVeh[this.laneBase[v.link] + lane];
    let lo = 0, hi = L.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (L[m].s < v.s) lo = m + 1; else hi = m; }
    // lo: first with s >= v.s
    let k = lo;
    if (k < L.length && L[k] === v) k++;
    const lead = k < L.length ? L[k] : null;
    const back = lo - 1 >= 0 ? L[lo - 1] : null;
    return {
      gap: lead ? lead.s - lead.p.length - v.s : Infinity,
      vl: lead ? lead.v : 0,
      lead,
      follower: back && back !== v ? back : null,
      gapBack: back && back !== v ? v.s - v.p.length - back.s : Infinity,
    };
  }

  private changeLane(v: Vehicle, lane: number, mandatory: boolean, dEnd: number): boolean {
    const A = this.graph.links[v.link];
    if (v.siren) {
      // Traffic making way doesn't count; anyone else needs a little room.
      for (const o of this.trackVeh[this.laneBase[v.link] + lane]) {
        if (o.yieldTo) continue;
        if (o.s > v.s - v.p.length - 2 && o.s - o.p.length < v.s + 2) return false;
      }
      return this.moveLane(v, lane);
    }
    const nb = this.neighbours(v, lane);
    if (!nb.follower && v.s - v.p.length < 60) {
      // The car behind may still be coming off the junction into that lane.
      for (const pi of this.feeders[this.laneBase[v.link] + lane]) {
        const L = this.trackVeh[this.pathBase + pi];
        if (!L.length) continue;
        const f = L[L.length - 1];
        const g = this.trackLen[this.pathBase + pi] - f.s + v.s - v.p.length;
        if (g < f.p.minGap + f.v * 1.2) return false;
      }
    }
    const urgency = mandatory ? Math.min(1, Math.max(0, 1 - dEnd / 200)) : 0;
    const minGap = v.p.minGap * (1 - 0.5 * urgency);
    // Nosing in at a crawl in front of a driver who has stopped to let us in needs less room.
    const crawl = mandatory && urgency > 0.9 && v.v < 1 && !!nb.follower && nb.follower.v < 0.5;
    const backNeed = crawl ? 0.5 : (nb.follower?.p.minGap ?? 0) * (1 - 0.5 * urgency);
    if (nb.gap < minGap || nb.gapBack < backNeed) return false;
    if (nb.follower && !crawl) {
      const f = nb.follower;
      const fv0 = Math.min(A.speed * f.speedFactor, f.p.maxSpeed);
      const fAcc = idm(f.v, fv0, nb.gapBack, f.v - v.v, f.p);
      if (fAcc < -(mandatory ? 2.5 + 2 * urgency : 2)) return false;
    }
    return this.moveLane(v, lane);
  }

  private moveLane(v: Vehicle, lane: number): boolean {
    const A = this.graph.links[v.link];
    const old = this.trackVeh[v.track];
    old.splice(v.idx, 1);
    for (let k = v.idx; k < old.length; k++) old[k].idx = k;
    v.lat += laneOffset(A, v.lane) - laneOffset(A, lane);
    v.lane = lane;
    this.want(v, -1);
    v.track = this.laneBase[v.link] + lane;
    this.insertSorted(v);
    this.planNext(v);
    v.wrongLane = 0;
    this.counters.laneChanges++;
    return true;
  }

  // ---- fleeing the police -----------------------------------------------------------------------

  /** Speed a fleeing driver wants on its current link. */
  private fleeSpeed(v: Vehicle): number {
    return Math.max(0.3, Math.min(v.p.maxSpeed, this.graph.links[v.link].speed * 1.45 + 5, v.cap));
  }

  /**
   * A fleeing driver changes lane whenever another lane lets it go faster,
   * on either side (undertaking too) and into gaps an ordinary driver would
   * leave alone, but only gaps that are really there. On a single
   * carriageway it overtakes in the oncoming lane when that is clear for long
   * enough.
   */
  private fleeLaneChange(v: Vehicle, A: SimLink): void {
    const dEnd = A.length - v.s;
    if (dEnd < 3 || v.s < v.p.length + 2) return;
    if (A.lanes < 2) { this.tryOvertake(v, A); return; }
    const { paths } = this.graph;
    const need = v.next >= 0 ? paths[v.next].fromLane : -1;
    if (need >= 0 && need !== v.lane && dEnd < Math.max(150, v.v * 7)) { this.fleeMove(v, v.lane + Math.sign(need - v.lane), false); return; }
    // Tyres going (a stinger): over to the nearside.
    if (v.cap < Infinity) { if (v.lane > 0) this.fleeMove(v, v.lane - 1, false); return; }
    const v0 = this.fleeSpeed(v);
    const usable = (lane: number) => need < 0 || dEnd > Math.max(300, v.v * 10)
      || A.paths.some((pi) => paths[pi].fromLane === lane && paths[pi].to === v.route[v.ri + 1]);
    const here = this.neighbours(v, v.lane);
    let best = -1, bestAcc = idm(v.v, v0, here.gap, v.v - here.vl, v.p) + 0.3;
    for (const lane of [v.lane + 1, v.lane - 1]) {
      if (lane < 0 || lane >= A.lanes || !usable(lane)) continue;
      if (this.anyBlocks && this.blockedAhead(this.laneBase[v.link] + lane, v.s - 10) < 200) continue;
      const nb = this.neighbours(v, lane);
      const a = idm(v.v, v0, nb.gap, v.v - nb.vl, v.p);
      if (a > bestAcc) { bestAcc = a; best = lane; }
    }
    if (best >= 0) this.fleeMove(v, best, best < v.lane && !!here.lead && here.gap < 80);
  }

  /** Into a real gap only: room to stop short of the vehicle ahead there, and the driver behind can stop short too. */
  private fleeMove(v: Vehicle, lane: number, undertaking: boolean): boolean {
    if (this.anyBlocks && this.blockedAhead(this.laneBase[v.link] + lane, v.s - 5) < 30) return false;
    const nb = this.neighbours(v, lane);
    if (nb.gap < 2 + v.v * 0.12 || nb.gapBack < 2) return false;
    const f = nb.follower, lead = nb.lead;
    if (f && f.v > v.v && ((f.v - v.v) ** 2) / (2 * f.p.brake * 1.5) > nb.gapBack - 1.5) return false;
    if (lead && v.v > lead.v && ((v.v - lead.v) ** 2) / (2 * v.p.brake * 1.5) > nb.gap - 1.5) return false;
    const tight = nb.gap < Math.max(8, v.v * 0.6) || (!!f && nb.gapBack < Math.max(8, f.v * 0.6));
    this.moveLane(v, lane);
    if (tight || undertaking) v.risky++;
    return true;
  }

  /**
   * Can an overtake carry on through this junction movement: straight on,
   * on the road with priority (or where two roads simply join), onto more
   * single carriageway with an oncoming lane.
   */
  private passThrough(pi: number): boolean {
    const { paths, links, nodes } = this.graph;
    const P = paths[pi], N = links[P.to], ctl = nodes[P.node].control;
    return P.turn === 'straight' && (ctl === 'none' || (ctl === 'priority' && !links[P.from].yields))
      && N.lanes === 1 && !N.ring && !N.spec.ramp && this.oppLink[N.id] >= 0;
  }

  /**
   * How far ahead (m) a vehicle can be out in the oncoming lane: along its
   * route, through junctions it can go straight over on the major road, to the
   * first it can't (or to anything blocking the oncoming lane), looking no
   * further than `max`. Calls `each` for every link of that stretch with the
   * distance from the vehicle's front to the link's start (negative for the
   * one it is on).
   */
  private passRun(v: Vehicle, max: number, each?: (link: number, start: number) => void): number {
    const { paths, links } = this.graph;
    let link: number, start: number, ri: number;
    if (v.onPath) {
      if (!this.passThrough(v.path)) return Math.max(0, paths[v.path].length - v.s);
      link = paths[v.path].to; start = paths[v.path].length - v.s; ri = v.ri + 1;
    } else { link = v.link; start = -v.s; ri = v.ri; }
    for (let n = 0; n < 16; n++) {
      const L = links[link], opp = this.oppLink[link];
      if (opp < 0 || L.lanes !== 1) return Math.max(0, start);
      const end = start + L.length;
      // (Visited whether or not it is blocked: what is in the oncoming lane there still counts.)
      each?.(link, start);
      if (this.anyBlocks) {
        // Roadworks or a stopped vehicle in the oncoming lane over the part we would use.
        const O = links[opp], k = O.length / L.length;
        const a = Math.max(0, -start - 20), b = Math.min(L.length, max - start);
        if (b > a && this.blockedAhead(this.laneBase[opp], (L.length - b) * k) < (b - a) * k) return Math.max(0, start + a);
      }
      if (end >= max || ri >= v.route.length - 1) return end;
      const pi = this.pathFor(link, 0, v.route[ri + 1]);
      if (pi < 0 || !this.passThrough(pi)) return end;
      start = end + paths[pi].length; link = paths[pi].to; ri++;
    }
    return start;
  }

  /**
   * How far (m) the oncoming lane ahead of a vehicle on a single carriageway
   * stays clear for the next `t` seconds, over the stretch it could overtake
   * on (up to `horizon` m): the least, over oncoming traffic (including what
   * is about to turn into it at the junctions), of its distance now less the
   * distance it covers in that time.
   */
  private oncomingRoom(v: Vehicle, t: number, horizon: number): number {
    const { links, paths } = this.graph;
    let room = Infinity;
    const see = (d: number, o: Vehicle) => {
      // d: its front, ahead of ours; it is no matter once wholly behind us.
      if (d + o.p.length < -v.p.length) return;
      room = Math.min(room, d - o.v * t);
    };
    /** Traffic turning into an oncoming lane at the junction `at` m ahead (and what is about to). */
    const into = (opp: number, at: number) => {
      for (const pi of this.feeders[this.laneBase[opp]]) {
        const P = paths[pi];
        for (const o of this.trackVeh[this.pathBase + pi]) see(at + P.length - o.s, o);
        const lt = this.laneBase[P.from] + P.fromLane, L = this.trackVeh[lt];
        for (let j = L.length - 1; j >= 0 && j >= L.length - 4; j--) if (L[j].next === pi) see(at + P.length + this.trackLen[lt] - L[j].s, L[j]);
      }
    };
    // Crossing a junction: what is coming through it, or out of the side roads, the other way.
    if (v.onPath && this.passThrough(v.path)) into(this.oppLink[paths[v.path].from], -v.s);
    this.passRun(v, horizon, (link, start) => {
      const A = links[link], opp = this.oppLink[link], O = links[opp], k = A.length / O.length;
      for (const o of this.trackVeh[this.laneBase[opp]]) see(start + (O.length - o.s) * k, o);
      into(opp, start + A.length);
      // Traffic can appear at any moment where the road enters the area.
      if (this.entrySet.has(opp)) room = Math.min(room, start + A.length + 20 - O.speed * t);
    });
    return room;
  }

  /**
   * Who is about a vehicle that is out overtaking, in its own lane along its
   * route (not counting others out overtaking): the first vehicle ahead and
   * the gap to it, the one it means to get past and how far ahead its front
   * is, and the first vehicle behind and the gap to it.
   */
  private passAround(v: Vehicle) {
    const { paths, links } = this.graph;
    const list = this.trackVeh[v.track];
    let ahead: Vehicle | null = null, front = Infinity, target: Vehicle | null = null, targetD = 0;
    const consider = (o: Vehicle, d: number) => {
      if (o.out) return false;
      if (!ahead) { ahead = o; front = d - o.p.length; }
      if (o.id === v.out) { target = o; targetD = d; return true; }
      return false;
    };
    let found = false;
    for (let k = v.idx + 1; k < list.length && !found; k++) found = consider(list[k], list[k].s - v.s);
    if (!found) this.ahead(v, 250, (t, d) => { for (const o of this.trackVeh[t]) if (consider(o, d + o.s)) return true; return false; });
    // Turning off just as we get there: not passed until it is really behind us.
    if (!found) {
      const o = this.byId(v.out);
      if (o && this.has(o)) {
        const p = this.pose(v), q = this.pose(o), d = (q.x - p.x) * Math.cos(p.heading) + (q.y - p.y) * Math.sin(p.heading);
        if (d > -v.p.length - 2 && Math.hypot(q.x - p.x, q.y - p.y) < 30) { target = o; targetD = d; if (!ahead) { ahead = o; front = d - o.p.length; } }
      }
    }
    let behind: Vehicle | null = null, back = Infinity;
    for (let k = v.idx - 1; k >= 0; k--) if (!list[k].out) { behind = list[k]; back = v.s - v.p.length - behind.s; break; }
    if (!behind) {
      // Just over a junction: who is still on the way through it, or coming up to it.
      const last = (t: number, base: number) => {
        const L = this.trackVeh[t];
        for (let j = L.length - 1; j >= 0; j--) if (!L[j].out) { behind = L[j]; back = v.s - v.p.length + base - L[j].s; return true; }
        return false;
      };
      if (v.onPath) {
        const P = paths[v.path], lt = this.laneBase[P.from] + P.fromLane;
        last(lt, this.trackLen[lt]);
      } else if (v.ri > 0) {
        for (const pi of links[v.route[v.ri - 1]].paths) {
          const P = paths[pi];
          if (P.to !== v.link || P.toLane !== v.lane) continue;
          const lt = this.laneBase[P.from] + P.fromLane;
          if (last(this.pathBase + pi, P.length) || last(lt, P.length + this.trackLen[lt])) break;
        }
      }
    }
    return { ahead: ahead as Vehicle | null, front, target: target as Vehicle | null, targetD, behind: behind as Vehicle | null, back };
  }

  /** Overtake on a single carriageway when held up and the oncoming lane is clear for long enough. */
  private tryOvertake(v: Vehicle, A: SimLink): void {
    if (v.out || v.cap < Infinity || A.ring || A.spec.ramp || this.oppLink[v.link] < 0) return;
    const list = this.trackVeh[v.track];
    let k = v.idx + 1;
    while (k < list.length && list[k].out) k++;
    if (k >= list.length) return;
    const lead = list[k], want = this.fleeSpeed(v);
    if (lead.s - lead.p.length - v.s > 50 || lead.v > want - 3) return;
    // Who to get past: the vehicle in front and any close behind it, up to a gap to pull back into
    // (a few moving vehicles; down the outside of a slow queue, up to ten).
    let last = lead, vMax = lead.v, n = 1;
    for (let j = k + 1; j < list.length; j++) {
      const o = list[j];
      if (o.out) continue;
      if (o.s - o.p.length - last.s > v.p.length + 16) break;
      if (++n > (Math.max(vMax, o.v) < 8 ? 10 : 3)) return;
      last = o; vMax = Math.max(vMax, o.v);
    }
    if (want - vMax < 4) return;
    const rel = last.s - v.s + v.p.length + 8;
    const t = passTime(rel, vMax, want, v.v) + 1.5;
    const d = vMax * (t - 0.5) + rel + 10;
    // Room to get past before the road stops allowing it (it may go straight over junctions on the major road).
    if (d > this.passRun(v, d + 25) - 25) return;
    if (this.oncomingRoom(v, t, d + PASS_MARGIN + 45 * t) < d + PASS_MARGIN) return;
    v.out = last.id;
    v.outAbort = false;
    v.shiftTo = -A.spec.width / 2;
    v.risky++;
  }

  /**
   * Out in the oncoming lane: get past and pull back in as soon as there is
   * room; if oncoming traffic gets too close first, drop back and pull in
   * behind (oncoming drivers brake and move over). Returns a limit on the
   * acceleration (Infinity: back in its own lane).
   */
  private overtaking(v: Vehicle, v0: number): number {
    const { ahead, front, target, targetD, behind, back } = this.passAround(v);
    const okBack = !behind || (back >= Math.max(3, behind.v * 0.3) && (behind.v <= v.v || ((behind.v - v.v) ** 2) / (2 * behind.p.brake * 1.5) < back - 1));
    const okFront = !ahead || front >= 2 + (v.v > ahead.v ? ((v.v - ahead.v) ** 2) / (2 * v.p.brake * 1.5) : 0);
    // Still to do: get past the last vehicle at the planned overtaking speed.
    const rel = target ? targetD + v.p.length + 8 : 0;
    const tr = target ? passTime(rel, target.v, v0, v.v) : 0;
    const still = target ? target.v * (tr + 1) + rel + 10 : 0;
    const run = this.passRun(v, still + 40);
    // (Room to stop, too, should it have to.)
    const need = Math.max(still + 15, (v.v * v.v) / (2 * v.p.brake * 1.6) + 10);
    const danger = this.oncomingRoom(v, tr + 1.5, need + 45 * (tr + 1.5)) < need || run < still + 15;
    if (okBack && okFront && (!target || danger || v.outAbort)) {
      v.out = 0; v.outAbort = false; v.shiftTo = 0;
      return Infinity;
    }
    // Past it, but the next one is too close to pull in ahead of: get past that one too.
    if (!target && !danger && !v.outAbort && ahead && !okFront && ahead.v < v.v) v.out = ahead.id;
    if (danger && !v.outAbort) { v.outAbort = true; v.risky += 2; }
    // Oncoming drivers see it coming: they slow and move over (and stop if it is close).
    const { links } = this.graph;
    this.passRun(v, 350, (link, start) => {
      const opp = this.oppLink[link], O = links[opp], k = links[link].length / O.length;
      for (const o of this.trackVeh[this.laneBase[opp]]) {
        const gap = start + (O.length - o.s) * k;
        if (gap < -o.p.length - v.p.length || gap > 350 || o.held) continue;
        o.yieldTo = v.id; o.yieldUntil = this.time + 1; o.shiftTo = 0.9;
        o.yieldSpeed = gap < 120 ? 0.5 : Math.max(4, o.v * 0.6);
        if (gap < 120) { o.stopGap = gap - 4; o.stopUntil = this.time + 0.3; }
      }
    });
    if (v.outAbort) {
      // Stuck out there: the driver behind holds back to let it in.
      if (behind && !okBack && back > -behind.p.length) { behind.stopGap = Math.max(0, back - 3); behind.stopUntil = this.time + 0.3; }
      // Dropping back: brake until there is a gap beside it to pull into;
      // stopped and boxed in from behind, edge forward into any room ahead.
      if (v.v > 0.5) return -v.p.brake * 1.6;
      if (!okBack && (!ahead || front > 4)) {
        const room = Math.min(ahead ? front - 2 : Infinity, this.oncomingRoom(v, 0, 60) - 8);
        if (room > 1) return idm(v.v, 3, room, ahead ? v.v - ahead.v : 0, v.p);
      }
      // (Come to a stand: no creeping on into the oncoming lane.)
      return -Math.min(v.p.brake * 1.6, v.v / SIM_DT);
    }
    // Getting past: flat out, but not out there where the road stops allowing it.
    return Math.min(idm(v.v, v0, Infinity, 0, v.p), idm(v.v, v0, Math.max(0.1, run - 5), v.v, v.p));
  }

  /** Make a car flee the police (or give up). */
  setFlee(v: Vehicle, on: boolean): void {
    v.flee = on;
    if (on) { v.p = FLEE_PARAMS; v.speedFactor = 1.25; v.yieldTo = 0; v.shiftTo = 0; v.risky = 0; return; }
    v.p = VEHICLE_PARAMS[v.kind];
    v.speedFactor = 1;
    v.cap = Infinity;
  }

  /** A patrol car joins a pursuit (or leaves it). */
  setChase(v: Vehicle, on: boolean): void {
    v.chase = on;
    if (v.look === 'police') v.p = on ? CHASE_PARAMS : EMERGENCY_PARAMS.police;
  }

  /** A fleeing vehicle near the end of its route goes on somewhere else instead of leaving the area. */
  extendRoute(v: Vehicle): void {
    if (v.ri < v.route.length - 3) return;
    // From the last link before the way out (a road leaving the area goes nowhere), and not out that way.
    const n = v.route.length, base = n - 2;
    if (base < v.ri + (v.onPath ? 1 : 0)) return;
    const from = v.route[base], out = v.route[n - 1];
    let r: number[] | null = null;
    for (let k = 0; k < 8 && (!r || r.length < 2 || r[1] === out); k++) r = this.routeFrom(from, v.kind);
    if (!r || r.length < 2 || r[1] === out) return;
    const keep = Math.max(0, v.ri - 6);
    v.route = [...v.route.slice(keep, base), ...r];
    v.ri -= keep;
    if (!v.onPath && !v.committed) this.planNext(v);
  }

  /** Keep a police car in a pursuit on the route of the vehicle it chases (catching it up first if it has lost it). */
  follow(c: Vehicle, t: Vehicle): void {
    if (c.committed || c.held) return;
    const ti = t.onPath ? t.ri + 1 : t.ri;
    if (ti >= t.route.length) return;
    const cLink = c.onPath ? c.route[c.ri + 1] : c.link;
    if (cLink === undefined) return;
    let i = -1;
    for (let j = ti; j >= 0; j--) if (t.route[j] === cLink) { i = j; break; }
    let route: number[];
    if (i >= 0) route = t.route.slice(i);
    else {
      const r = this.router.routeAny(cLink, t.route[ti], cLink !== t.route[ti]);
      if (!r) return;
      route = [...r, ...t.route.slice(ti + 1)];
    }
    if (c.onPath) { c.route = [c.route[c.ri], ...route]; c.ri = 0; }
    else { c.route = route; c.ri = 0; this.planNext(c); }
    c.dest = -1;
    c.reached = false;
  }

  /** Send a vehicle (an emergency vehicle already on the road) to stop at a spot. */
  sendTo(v: Vehicle, to: { link: number; s: number }): boolean {
    const at = v.onPath ? v.route[v.ri + 1] : v.link;
    if (at === undefined) return false;
    const r = at === to.link && (v.onPath || to.s > v.s + 5) ? [at] : this.router.routeAny(at, to.link, at !== to.link);
    if (!r) return false;
    if (v.onPath) { v.route = [v.route[v.ri], ...r]; v.ri = 0; }
    else { v.route = r; v.ri = 0; if (!v.committed) this.planNext(v); }
    const T = this.graph.links[to.link];
    v.dest = Math.min(T.length - 1, Math.max(Math.min(5, T.length - 1), to.s));
    v.reached = false;
    return true;
  }

  /**
   * A route from one spot to another for ordinary traffic (closed roads
   * avoided): either carriageway, or either direction of a single
   * carriageway, at each end, whichever is quickest. Null: no way there.
   */
  tripRoute(from: { link: number; s: number }[], to: { link: number; s: number }[]): { route: number[]; from: { link: number; s: number }; to: { link: number; s: number } } | null {
    let best: { route: number[]; from: { link: number; s: number }; to: { link: number; s: number } } | null = null, bestCost = Infinity;
    const L = this.graph.links;
    for (const a of from) for (const b of to) {
      if (this.router.isClosed(a.link) || this.router.isClosed(b.link)) continue;
      let route: number[] | null, cost: number;
      if (a.link === b.link && b.s > a.s + 10) { route = [a.link]; cost = (b.s - a.s) / L[a.link].speed; }
      else {
        // (Back to a spot behind it on the same link: round the block.)
        route = a.link === b.link ? this.router.routeAny(a.link, b.link, false) : this.router.route(a.link, b.link);
        if (!route) continue;
        cost = 0;
        for (const l of route) cost += L[l].length / L[l].speed;
        cost -= a.s / L[a.link].speed + (L[b.link].length - b.s) / L[b.link].speed;
      }
      if (route && cost < bestCost) { bestCost = cost; best = { route, from: a, to: b }; }
    }
    return best;
  }

  /**
   * Start a scenario journey: a vehicle of the given kind joins the road at
   * `from` (as near as there is room, any lane) and drives `route` to `arriveAt`
   * metres along its last link. Null when there is no room just now.
   */
  startTrip(kind: VehicleKind, route: number[], s: number, arriveAt: number, trip: number): Vehicle | null {
    const L = this.graph.links[route[0]];
    const lanes = [...Array(L.lanes).keys()].sort(() => this.rnd() - 0.5);
    for (const ds of [0, -10, 10, -20]) {
      const at = Math.min(L.length - 1, Math.max(VEHICLE_PARAMS[kind].length, s + ds));
      for (const lane of lanes) {
        const v = this.placeVehicle(kind, route.slice(), 0, lane, at, 0.6);
        if (!v) continue;
        v.trip = trip;
        v.arriveAt = arriveAt;
        this.counters.spawned++;
        return v;
      }
    }
    return null;
  }

  /** Send a vehicle already on the road (carried over to a new network) on to a scenario destination. */
  setTrip(v: Vehicle, to: { link: number; s: number }, trip: number): boolean {
    const at = v.onPath ? v.route[v.ri + 1] : v.link;
    if (at === undefined) return false;
    const r = at === to.link && (v.onPath || to.s > v.s + 5) ? [at] : at === to.link ? this.router.routeAny(at, to.link, false) : this.router.route(at, to.link);
    if (!r) return false;
    if (v.onPath) { v.route = [v.route[v.ri], ...r]; v.ri = 0; }
    else { v.route = r; v.ri = 0; if (!v.committed) this.planNext(v); }
    v.trip = trip;
    v.arriveAt = to.s;
    return true;
  }

  /** A scenario vehicle carries on as ordinary traffic (its scenario was removed). */
  endTrip(v: Vehicle): void {
    v.trip = 0;
    v.arriveAt = -1;
    const last = v.route[v.route.length - 1];
    if (this.exitSet.has(last)) return;
    const more = this.routeFrom(last, v.kind);
    if (more && more.length > 1) v.route = [...v.route, ...more.slice(1)];
    if (!v.onPath && !v.committed) this.planNext(v);
  }

  /** A scenario's journeys that have ended since its last call (arrived, or lost on the way). */
  takeTripEnds(trip: number): TripEnd[] {
    const out: TripEnd[] = [], keep: TripEnd[] = [];
    // (Ends nobody collects, of a scenario since removed, are dropped after a minute.)
    for (const e of this.tripEnds) (e.trip === trip ? out : this.time - e.time < 60 ? keep : null)?.push(e);
    this.tripEnds = keep;
    return out;
  }

  /** Vehicle by id (null: not in the simulation). */
  byId(id: number): Vehicle | null {
    for (const v of this.vehicles) if (v.id === id) return v;
    return null;
  }

  // ---- vehicles in and out ---------------------------------------------------------------------

  /**
   * A new trip: where it starts (a road end, or `s` metres along a link at a
   * building), the vehicle, and its route. Vans and lorries only start and
   * end at places that take deliveries, or are through traffic.
   */
  private newRoute(): { route: number[]; kind: VehicleKind; s: number; atPlace: boolean } | null {
    const { links } = this.graph;
    if (!this.buildingTrips) {
      // Between road ends.
      for (let k = 0; k < 5; k++) {
        const e = this.entries[pickWeighted(this.entryW, this.entryTotal, this.rnd)];
        if (e === undefined) return null;
        if (this.router.isClosed(e)) continue; // nothing starts on a closed road
        const x = this.exits[pickWeighted(this.exitW, this.exitTotal, this.rnd)];
        if (x === undefined || (x !== e && links[x].to === links[e].from)) continue;
        const route = this.router.route(e, x);
        if (!route || (k < 4 && this.turnsBack(route, 0))) continue;
        return { route, kind: this.pickKind(links[e].spec.roadClass), s: 0, atPlace: false };
      }
      return null;
    }
    for (let k = 0; k < 5; k++) {
      let o = this.origins[pickWeighted(this.originW, this.originTotal, this.rnd)];
      if (o === undefined) return null;
      const kind = this.pickKind(links[o.link].spec.roadClass);
      const goods = kind === 'van' || kind === 'lorry';
      if (goods && o.place >= 0 && !(this.placeGoods[o.place] > 0)) {
        o = this.origins[pickWeighted(this.originGoodsW, this.originGoodsTotal, this.rnd)];
        if (o === undefined) continue;
      }
      const e = o.link;
      if (this.router.isClosed(e)) continue; // nothing starts on a closed road
      const x = this.pickExit(kind);
      if (x === undefined || (x !== e && links[x].to === links[e].from) || (x === e && o.place >= 0)) continue;
      const route = this.router.route(e, x);
      if (!route || (k < 4 && this.turnsBack(route, 0))) continue;
      const s = o.place >= 0 ? this.placeLo[o.place] + this.rnd() * (this.placeHi[o.place] - this.placeLo[o.place]) : 0;
      return { route, kind, s, atPlace: o.place >= 0 };
    }
    return null;
  }

  /** A destination link for a vehicle of this kind (vans and lorries: deliveries or the way out). */
  private pickExit(kind?: VehicleKind): number | undefined {
    const goods = this.buildingTrips && (kind === 'van' || kind === 'lorry') && this.exitGoodsTotal > 0;
    return goods ? this.exits[pickWeighted(this.exitGoodsW, this.exitGoodsTotal, this.rnd)] : this.exits[pickWeighted(this.exitW, this.exitTotal, this.rnd)];
  }

  /** Where along its last link an ordinary vehicle bound for a building leaves the road (−1: at the end). */
  private arrivalSpot(v: Vehicle): number {
    const i = this.placeOf[v.link];
    if (i < 0 || v.trip || v.siren || v.flee || v.chase || v.look || v.held || v.dest >= 0) return -1;
    // (Where the road also leaves the area, some are going further.)
    if (this.transitShare[v.link] > 0 && (v.id * 0.3819660113) % 1 < this.transitShare[v.link]) return -1;
    const f = (v.id * 0.6180339887) % 1;
    return this.placeLo[i] + f * (this.placeHi[i] - this.placeLo[i]);
  }

  /** A route from a given link to a randomly chosen road end. */
  private routeFrom(from: number, kind?: VehicleKind): number[] | null {
    if (this.exitSet.has(from) && this.rnd() < 0.3) return [from];
    // Drivers carry on the way they are going: a destination that means
    // turning round (back down a side road, round a short block, through a
    // gap in the central reserve) is only taken when nothing else will do.
    let fallback: number[] | null = null;
    for (let k = 0; k < 12; k++) {
      const x = this.pickExit(kind);
      if (x === undefined) return null;
      const route = this.router.route(from, x);
      if (!route) continue;
      if (!this.turnsBack(route, 0)) return route;
      fallback ??= route;
    }
    return this.exitSet.has(from) ? [from] : fallback;
  }

  /**
   * Does a route turn back on itself from link index i on: come back the
   * other way within about 60 m (a U-turn through a gap in the central
   * reserve, into a side road and straight back out, round a tiny loop)?
   * Roundabouts are the proper place to turn round and don't count.
   */
  private turnsBack(route: number[], i0: number): boolean {
    const { links } = this.graph;
    for (let i = i0; i + 1 < route.length; i++) {
      const A = links[route[i]];
      if (A.ring) continue;
      const a0 = A.line[A.line.length - 2], a1 = A.line[A.line.length - 1];
      const ax = a1[0] - a0[0], ay = a1[1] - a0[1], an = Math.hypot(ax, ay);
      let between = 0;
      for (let j = i + 1; j < route.length && j <= i + 3; j++) {
        const C = links[route[j]];
        if (C.ring) break;
        const c0 = C.line[0], c1 = C.line[1];
        const cx = c1[0] - c0[0], cy = c1[1] - c0[1], cn = Math.hypot(cx, cy);
        if (an > 0 && cn > 0 && (ax * cx + ay * cy) / (an * cn) < -0.85 && Math.hypot(a1[0] - c0[0], a1[1] - c0[1]) < 60) return true;
        between += C.length;
        if (between > 60) break;
      }
    }
    return false;
  }

  private pickKind(roadClass: string): VehicleKind {
    const mix = vehicleMix(roadClass);
    const w = VEHICLE_KINDS.map((k) => mix[k]);
    return VEHICLE_KINDS[pickWeighted(w, w.reduce((a, b) => a + b, 0), this.rnd)];
  }

  private spawn(): Vehicle | null {
    const r = this.newRoute();
    if (!r) return null;
    // Fewer people set off into a jam: the slower the way is now than
    // normal, the less likely the trip is made (until the queue eases).
    if (this.respondToDelay && this.router.version) {
      const delay = this.routeDelay(r.route);
      const slow = delay > 0 ? 1 + delay / this.router.routeTime(r.route, 0, false) : 1;
      if (slow > 1 && this.rnd() > slow ** -DELAY_ELASTICITY) { this.counters.deterred++; return null; }
    }
    const link = this.graph.links[r.route[0]];
    // (Pulling out from a building: from the kerb, slowly.)
    const lane = r.atPlace ? 0 : Math.floor(this.rnd() * link.lanes);
    const v = this.placeVehicle(r.kind, r.route, 0, lane, r.s, r.atPlace ? 0.25 : 0.75);
    if (v) this.counters.spawned++;
    return v;
  }

  /** Put a vehicle on a lane if there is room; null otherwise. */
  private placeVehicle(
    kind: VehicleKind, route: number[], ri: number, lane: number, s: number, speedShare: number,
    carry?: { id: number; speed: number; clearance: number }, params?: VehicleParams,
  ): Vehicle | null {
    const link = this.graph.links[route[ri]];
    const p = params ?? VEHICLE_PARAMS[kind];
    const track = this.laneBase[link.id] + lane;
    const L = this.trackVeh[track];
    // New vehicles start fully on the road; carried ones keep their exact place (rear may still be over the junction).
    s = carry ? Math.max(s, 0.1) : Math.max(s, p.length);
    if (s > link.length) return null;
    let gapAhead = Infinity;
    for (const o of L) {
      const ahead = o.s - o.p.length - s;
      const behind = s - p.length - o.s;
      const clear = carry?.clearance ?? 6;
      if (ahead < clear && behind < clear) return null;
      if (ahead >= 0) gapAhead = Math.min(gapAhead, ahead);
    }
    const speedFactor = 0.93 + this.rnd() * 0.14;
    const vFree = Math.min(link.speed * speedFactor, p.maxSpeed) * speedShare;
    if (carry) this.nextId = Math.max(this.nextId, carry.id + 1);
    const v: Vehicle = {
      id: carry ? carry.id : this.nextId++, kind, p, speedFactor, route, ri, onPath: false, link: link.id, lane, path: -1, next: -1,
      track, s,
      v: carry ? Math.min(carry.speed, vFree) : Number.isFinite(gapAhead) ? Math.min(vFree, Math.max(0, gapAhead - p.minGap) / 2) : vFree,
      acc: 0, lat: 0, committed: false, wait: 0, wrongLane: 0, wantLane: -1, laneTimer: this.rnd() * 0.5, idx: 0, slot: this.vehicles.length,
      held: 0, look: null, skew: 0, nudge: 0,
      siren: false, dest: -1, reached: false, yieldTo: 0, yieldUntil: 0, yieldSpeed: 0, shift: 0, shiftTo: 0,
      flee: false, chase: false, out: 0, outAbort: false, stopGap: Infinity, stopUntil: -1, risky: 0, cap: Infinity, trip: 0, arriveAt: -1,
      routeVer: this.router.version,
    };
    this.planNext(v);
    this.vehicles.push(v);
    this.insertSorted(v);
    return v;
  }

  private remove(v: Vehicle): void {
    if (v.held) this.unhold(v);
    if (v.siren) this.sirens.delete(v.id);
    if (v.committed && v.next >= 0) this.pathReserve[v.next]--;
    this.want(v, -1);
    const L = this.trackVeh[v.track];
    const i = L.indexOf(v);
    if (i >= 0) { L.splice(i, 1); for (let k = i; k < L.length; k++) L[k].idx = k; }
    const last = this.vehicles.pop()!;
    if (last !== v) { this.vehicles[v.slot] = last; last.slot = v.slot; }
  }

  // ---- tracks ---------------------------------------------------------------------------------------

  private moveTo(v: Vehicle, track: number, s: number): void {
    const L = this.trackVeh[v.track];
    const i = L.indexOf(v);
    if (i >= 0) { L.splice(i, 1); for (let k = i; k < L.length; k++) L[k].idx = k; }
    if (v.wantLane >= 0) { this.wanting[v.track]--; this.wanting[track]++; }
    v.track = track;
    v.s = s;
    this.insertSorted(v);
  }

  private insertSorted(v: Vehicle): void {
    const L = this.trackVeh[v.track];
    let i = 0;
    while (i < L.length && L[i].s < v.s) i++;
    L.splice(i, 0, v);
    for (let k = i; k < L.length; k++) L[k].idx = k;
  }

  /** Keep each lane's vehicles in order and never overlapping. */
  private sortTracks(): void {
    for (const v of this.vehicles) {
      if (v.idx !== 0) continue; // visit each occupied track once, from its first vehicle
      const L = this.trackVeh[v.track];
      if (L[0] !== v || L.length < 2) continue;
      for (let i = 1; i < L.length; i++) {
        const x = L[i];
        let j = i - 1;
        while (j >= 0 && L[j].s > x.s) { L[j + 1] = L[j]; j--; }
        L[j + 1] = x;
      }
      for (let i = L.length - 1; i >= 0; i--) {
        L[i].idx = i;
        if (i < L.length - 1) {
          const lead = L[i + 1];
          const maxS = lead.s - lead.p.length - 0.2;
          // (An emergency vehicle passing traffic that has moved aside for it: side by side, not in line.)
          const aside = (L[i].siren && lead.yieldTo && !lead.held) || (lead.siren && L[i].yieldTo && !L[i].held) || !!L[i].out || !!lead.out;
          if (L[i].s > maxS && !aside) { L[i].s = Math.max(0, maxS); L[i].v = Math.min(L[i].v, lead.v); }
        }
      }
    }
  }

  private updateSignals(): void {
    for (const sg of this.signals) {
      const t = (this.time + sg.offset) % sg.cycle;
      let active: number, inSlot: number;
      if (sg.uniform) {
        const slot = sg.greens[0] + SIGNAL_AMBER + sg.allRed;
        active = Math.floor(t / slot);
        inSlot = t - active * slot;
      } else {
        active = 0; inSlot = t;
        while (active < sg.greens.length - 1 && inSlot >= sg.greens[active] + SIGNAL_AMBER + sg.allRed) {
          inSlot -= sg.greens[active] + SIGNAL_AMBER + sg.allRed;
          active++;
        }
      }
      const green = sg.greens[active] ?? 0;
      sg.phases.forEach((ph, i) => {
        const state = i !== active ? RED : inSlot < green ? GREEN : inSlot < green + SIGNAL_AMBER ? AMBER : RED;
        for (const l of ph) {
          if (state === RED && this.linkSignal[l] !== RED) this.linkRedSince[l] = this.time;
          this.linkSignal[l] = state;
        }
      });
    }
  }

  // ---- output ---------------------------------------------------------------------------------------

  /** World position and heading of a vehicle (local metres, radians anticlockwise from east). */
  // ---- event hooks ------------------------------------------------------------------------------------

  /**
   * Hold the vehicle nearest behind a point of a lane (within `back` metres),
   * or put a new one there: it stops where it is and stays, an obstruction
   * in its lane, until released. Null when there is no room yet.
   */
  holdAt(link: number, lane: number, s: number, eventId: number, back: number, kind?: VehicleKind, force = false): Vehicle | null {
    let best = this.nearestBehind(link, lane, s, back);
    if (!best) {
      const k = kind ?? this.pickKind(this.graph.links[link].spec.roadClass);
      const p = VEHICLE_PARAMS[k];
      s = Math.max(s, p.length);
      // `force`: put it back exactly there (after a rebuild), moving traffic out of the way.
      if (force) {
        for (const o of [...this.trackVeh[this.laneBase[link] + lane]]) {
          if (!o.held && o.s > s - p.length - 1 && o.s - o.p.length < s + 1) this.remove(o);
        }
      }
      best = this.placeVehicle(k, [link], 0, lane, s, 0, { id: this.nextId, speed: 0, clearance: force ? 0.2 : 1 });
      if (best) this.sortTracks();
    }
    if (best) this.hold(best, eventId);
    return best;
  }

  /** The vehicle nearest behind a point of a lane, within `back` metres (not one already held). */
  nearestBehind(link: number, lane: number, s: number, back: number): Vehicle | null {
    let best: Vehicle | null = null;
    for (const o of this.trackVeh[this.laneBase[link] + lane]) if (!o.held && o.s <= s && s - o.s <= back && (!best || o.s > best.s)) best = o;
    return best;
  }

  /** Hold a vehicle (stop it and keep it where it stops). */
  hold(v: Vehicle, eventId: number): void {
    if (v.held || v.onPath) return;
    if (v.committed && v.next >= 0) { this.pathReserve[v.next]--; v.committed = false; }
    v.held = eventId;
    this.want(v, -1);
    const list = this.heldOn.get(v.track) ?? [];
    list.push(v);
    this.heldOn.set(v.track, list);
  }

  private unhold(v: Vehicle): void {
    const list = this.heldOn.get(v.track);
    if (list) {
      const i = list.indexOf(v);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) this.heldOn.delete(v.track);
    }
    v.held = 0;
  }

  /**
   * Let a held vehicle go: it drives off to somewhere new (or on along its
   * own route with `keepRoute`), or (`remove`) is taken away.
   */
  release(v: Vehicle, remove: boolean, keepRoute = false): void {
    if (this.vehicles[v.slot] !== v) return; // already gone
    if (remove) { this.remove(v); return; }
    this.unhold(v);
    v.look = null; v.skew = 0; v.nudge = 0;
    if (!keepRoute || v.ri >= v.route.length - 1) {
      v.route = this.routeFrom(v.link, v.kind) ?? [v.link];
      v.ri = 0;
    }
    v.wait = 0;
    this.planNext(v);
  }

  /**
   * Close a link to traffic (a collision, a road closure), or open it again.
   * Routes no longer use it; vehicles heading for it find another way, except
   * those already on it or committed to entering it, which are trapped until
   * it opens (or an event lets them past). Nothing new starts on it.
   */
  closeLink(link: number, closed: boolean): void {
    if (this.router.isClosed(link) === closed) return;
    this.router.setClosed(link, closed);
    if (!closed) return;
    const { paths } = this.graph;
    for (const v of this.vehicles) {
      if (v.held) continue;
      const j = v.route.indexOf(link, v.ri + 1);
      if (j < 0 || (v.onPath && j === v.ri + 1)) continue;
      const base = v.onPath ? paths[v.path].to : v.link;
      if (this.router.isClosed(base)) continue;
      const keep = v.route.slice(0, v.onPath ? v.ri + 1 : v.ri);
      const dest = v.route[v.route.length - 1];
      const r = (dest !== link ? this.router.route(base, dest) : null) ?? this.routeFrom(base, v.kind);
      if (!r || r.includes(link)) continue; // no other way: it joins the queue
      if (!v.onPath && v.committed && v.next >= 0) { this.pathReserve[v.next]--; v.committed = false; }
      v.route = [...keep, ...r];
      if (!v.onPath) this.planNext(v);
    }
  }

  isClosed(link: number): boolean { return this.router.isClosed(link); }

  // ---- emergency vehicles ----------------------------------------------------------------------------

  /**
   * Put an emergency vehicle on the road at `from` (as near as there is
   * room), heading for `to` (it stops there and reports `reached`), or with
   * no `to` for somewhere to leave the area by. On blue lights (`siren`) it
   * takes priority at junctions, closed roads don't stop it, and traffic
   * ahead makes way. Null when there is no route or no room.
   */
  dispatch(look: EmergencyKind, from: { link: number; s: number }, to: { link: number; s: number } | null, siren: boolean): Vehicle | null {
    const L = this.graph.links[from.link];
    const p = EMERGENCY_PARAMS[look];
    let route: number[] | null;
    if (to) route = this.router.routeAny(from.link, to.link, !(to.link === from.link && to.s < from.s + 10));
    else route = this.routeFrom(from.link) ?? this.anyExitRoute(from.link);
    if (!route) return null;
    const lanes = [...Array(L.lanes).keys()];
    for (const ds of [0, -8, 8, -16, 16, -30, 30, -50]) {
      const s = Math.min(L.length - 0.5, Math.max(Math.min(p.length, L.length - 0.5), from.s + ds));
      for (const lane of lanes) {
        const v = this.placeVehicle(EMERGENCY_BASE[look], route, 0, lane, s, 0, { id: this.nextId, speed: 0, clearance: 1.5 }, p);
        if (!v) continue;
        v.look = look;
        v.siren = siren;
        v.speedFactor = 1;
        if (to) {
          const T = this.graph.links[to.link];
          v.dest = Math.min(T.length - 1, Math.max(Math.min(5, T.length - 1), to.s));
        }
        if (siren) this.sirens.set(v.id, v);
        this.sortTracks();
        return v;
      }
    }
    return null;
  }

  /** Lights on or off (an ambulance leaving for hospital on blue lights, or not). */
  setSiren(v: Vehicle, on: boolean): void {
    v.siren = on;
    if (on) this.sirens.set(v.id, v); else this.sirens.delete(v.id);
  }

  /** Take a vehicle off the road (an emergency vehicle that has arrived and parks up). */
  take(v: Vehicle): void {
    if (this.vehicles[v.slot] === v) this.remove(v);
  }

  /** A way out of the area from a link, closed roads or not (an emergency vehicle leaving a closed road). */
  private anyExitRoute(from: number): number[] | null {
    if (this.exitSet.has(from)) return [from];
    for (let k = 0; k < 8; k++) {
      const x = this.exits[pickWeighted(this.exitW, this.exitTotal, this.rnd)];
      if (x === undefined) return null;
      if (this.buildingTrips && !this.exitSet.has(x)) continue; // out of the area, not to a building
      const r = this.router.routeAny(from, x);
      if (r) return r;
    }
    return null;
  }

  /**
   * Time (s) an emergency vehicle needs from the start of every link to `to`
   * (blue lights: about three quarters of the normal time). For choosing a
   * station or the area edge to set off from.
   */
  emergencyTimesTo(to: number): Float64Array {
    const t = this.router.timesTo(to);
    const links = this.graph.links;
    for (let i = 0; i < t.length; i++) if (Number.isFinite(t[i])) t[i] = (t[i] + links[i].length / Math.max(1, links[i].speed)) * 0.75;
    return t;
  }

  /** Route length (m) from a link to another for an emergency vehicle (Infinity: none). */
  emergencyRouteLength(from: number, to: number): number {
    const r = this.router.routeAny(from, to);
    if (!r) return Infinity;
    let d = 0;
    for (const l of r) d += this.graph.links[l].length;
    return d;
  }

  /** Links where traffic enters the area from outside it. */
  get entryLinks(): readonly number[] { return this.entries; }

  /**
   * Traffic within YIELD_AHEAD metres ahead of each emergency vehicle on blue
   * lights makes way. On a road with several lanes they form a corridor (the
   * UK mirror of the continental rule: the offside lane moves right, every
   * other lane moves left) and slow down; the emergency vehicle drives down
   * the gap. On a single carriageway drivers ease over onto the verge and
   * slow or stop; oncoming drivers move left and slow where it passes.
   */
  private markYields(): void {
    const { links } = this.graph;
    for (const S of this.sirens.values()) {
      if (this.vehicles[S.slot] !== S) { this.sirens.delete(S.id); continue; }
      let ri = S.onPath ? S.ri + 1 : S.ri;
      let budget = YIELD_AHEAD, base = S.onPath ? this.trackLen[S.track] - S.s : 0;
      let near = false, slowest = Infinity;
      for (let k = 0; k < 6 && budget > 0 && ri < S.route.length; k++, ri++) {
        const L = links[S.route[ri]];
        const own = k === 0 && !S.onPath;
        const from = own ? S.s - 8 : 0;
        const to = Math.min(L.length, Math.max(0, from) + budget);
        const n = L.lanes, w = L.laneWidth;
        // The corridor runs between lane c and lane c + 1.
        const c = n > 1 ? (own ? (S.lane === n - 1 ? n - 2 : S.lane) : n - 2) : 0;
        for (let l = 0; l < n; l++) {
          for (const o of this.trackVeh[this.laneBase[L.id] + l]) {
            if (o === S || o.held || o.siren || o.flee || o.s < from || o.s - o.p.length > to) continue;
            const ahead = own ? o.s - S.s : base + o.s;
            if (ahead > -o.p.length && ahead < 100) slowest = Math.min(slowest, o.v);
            o.yieldTo = S.id;
            o.yieldUntil = this.time + 2;
            if (n === 1) {
              o.shiftTo = Math.min(1.3, w * 0.36);
              o.yieldSpeed = ahead < 90 ? 1 : 5;
              if (own && ahead > -o.p.length - 3 && ahead < 60) near = true;
            } else {
              o.shiftTo = l <= c ? 0.95 : -0.95;
              o.yieldSpeed = Math.max(5, S.v * 0.55);
              if (own && ahead < 90) near = true;
            }
          }
        }
        // Oncoming traffic on a single carriageway moves left and slows as it passes.
        const opp = this.oppLink[L.id];
        if (opp >= 0) {
          const O = links[opp];
          const oFrom = O.length * (1 - to / L.length) - 15, oTo = O.length * (1 - Math.max(0, from) / L.length) + 15;
          for (const o of this.trackVeh[this.laneBase[opp]]) {
            if (o.held || o.siren || o.flee || o.s < oFrom || o.s - o.p.length > oTo) continue;
            o.yieldTo = S.id;
            o.yieldUntil = this.time + 2;
            o.shiftTo = 0.8;
            o.yieldSpeed = 6;
          }
        }
        // Where to drive: down the corridor, or out round the traffic that has pulled over.
        if (own) {
          if (n === 1) S.shiftTo = near ? -w * 0.55 : 0;
          else S.shiftTo = !near ? 0 : S.lane === c ? -w / 2 : S.lane === c + 1 ? w / 2 : 0;
        }
        budget -= to - Math.max(0, from);
        base += L.length - Math.max(0, from);
      }
      if (S.onPath) S.shiftTo = 0;
      // Past traffic that has moved aside: no more than ~20 mph faster than it.
      // (Chasing: as fast as it dares, or the suspect gets away.)
      S.yieldSpeed = slowest < Infinity ? slowest + (S.chase ? 20 : 9) : 0;
    }
  }

  /** The vehicle an emergency vehicle follows: the first ahead that isn't making way. */
  private sirenLeader(v: Vehicle, maxDist: number): { gap: number; vl: number } {
    const list = this.trackVeh[v.track];
    for (let k = v.idx + 1; k < list.length; k++) {
      const l = list[k];
      if ((l.yieldTo && !l.held) || l.out) continue;
      return { gap: l.s - l.p.length - v.s, vl: l.v };
    }
    let gap = Infinity, vl = 0;
    this.ahead(v, maxDist, (t, d) => {
      for (const o of this.trackVeh[t]) {
        if ((o.yieldTo && !o.held) || o.out) continue;
        gap = d + o.s - o.p.length;
        vl = o.v;
        return true;
      }
      return false;
    });
    return { gap, vl };
  }

  /**
   * On blue lights a junction is ours unless someone is already in our way
   * in it, or has claimed a movement that crosses ours: signals and priority
   * don't hold us (we slow right down first, see decide).
   */
  private sirenMayEnter(v: Vehicle, dEnd: number): boolean {
    const { paths } = this.graph;
    const P = paths[v.next];
    const qs = this.pathConflicts[P.id], at = this.pathConflictAt[P.id];
    const myRest = dEnd + P.length;
    for (let c = 0; c < qs.length; c++) {
      const q = qs[c];
      const Q = paths[q];
      const merge = Q.to === P.to && Q.toLane === P.toLane;
      if (this.pathReserve[q] > 0) return false;
      for (const o of this.trackVeh[this.pathBase + q]) {
        if (merge) { if (Math.abs(Q.length - o.s - myRest) < o.p.length + v.p.length + 4) return false; }
        else if (o.s - o.p.length < at[c] + 1) return false;
      }
    }
    return true;
  }

  /** Is this vehicle still in the simulation? */
  has(v: Vehicle): boolean { return this.vehicles[v.slot] === v; }

  /** Distance from s to the nearest held vehicle's rear ahead in a lane (Infinity: none). */
  private heldAhead(track: number, s: number): number {
    const list = this.heldOn.get(track);
    if (!list) return Infinity;
    let d = Infinity;
    for (const o of list) if (o.s > s) d = Math.min(d, o.s - o.p.length - s);
    return d;
  }

  private get anyBlocks(): boolean { return this.heldOn.size > 0 || this.closures.size > 0; }

  /**
   * Distance from s to the nearest obstruction ahead in a lane: a held
   * vehicle's rear, or the start of a coned-off stretch (0 inside one).
   * Stop lines don't count: nobody changes lane for them. Infinity: none.
   */
  private blockedAhead(track: number, s: number): number {
    let d = this.heldOn.size ? this.heldAhead(track, s) : Infinity;
    const c = this.closures.get(track);
    if (c) for (let k = 0; k < c.length; k += BLOCK) if (!c[k + 3] && c[k + 1] > s) d = Math.min(d, Math.max(0, c[k] - s));
    return d;
  }

  /**
   * Distance from a vehicle's front to the nearest closure or stop line it
   * must stop at, in its lane and the lanes its route leads into. A vehicle
   * already past the start of a closure drives on out of it; at a stop line
   * that turns red too late to stop comfortably it carries on through.
   */
  private closureGap(v: Vehicle, look: number): number {
    const stopping = (v.v * v.v) / (2 * v.p.brake);
    let best = Infinity;
    const check = (track: number, d: number, s: number) => {
      const c = this.closures.get(track);
      if (!c) return;
      for (let k = 0; k < c.length; k += BLOCK) {
        if (c[k] <= s) continue;
        const g = d + c[k] - Math.max(0, s);
        if (c[k + 3] && (g < stopping || v.siren)) continue;
        best = Math.min(best, g);
      }
    };
    if (!v.onPath) check(v.track, 0, v.s);
    if (best === Infinity) {
      this.ahead(v, look, (t, d) => {
        if (t < this.pathBase) check(t, d, -1);
        return best < Infinity;
      });
    }
    return best;
  }

  /**
   * Close part of a lane (roadworks): drivers leave the lane before `from`
   * (a mandatory lane change, with the usual "let them in" courtesy) and
   * don't move back into it until past `to`. `soft`: a stop line instead
   * (temporary lights at red): traffic that can still stop waits behind
   * `from`, nobody changes lane for it.
   */
  closeLane(link: number, lane: number, from: number, to: number, owner: number, soft = false): void {
    const t = this.laneBase[link] + lane;
    const c = this.closures.get(t) ?? [];
    c.push(from, to, owner, soft ? 1 : 0);
    this.closures.set(t, c);
  }

  /** Remove every lane closure / stop line with this owner. */
  clearLaneClosures(owner: number): void {
    for (const [t, c] of this.closures) {
      const kept: number[] = [];
      for (let k = 0; k < c.length; k += BLOCK) if (c[k + 2] !== owner) kept.push(...c.slice(k, k + BLOCK));
      if (kept.length) this.closures.set(t, kept); else this.closures.delete(t);
    }
  }

  /** Vehicles (not held) on a stretch of a link, any lane: [from, to] metres along it. */
  vehiclesOn(link: number, from: number, to: number): Vehicle[] {
    const out: Vehicle[] = [];
    const L = this.graph.links[link];
    for (let k = 0; k < L.lanes; k++) {
      for (const o of this.trackVeh[this.laneBase[link] + k]) if (!o.held && o.s >= from && o.s - o.p.length <= to) out.push(o);
    }
    return out;
  }

  /** Is a vehicle stuck in a queue behind an event's obstruction (spared by the gridlock breaker)? */
  private queuedForEvent(v: Vehicle): boolean {
    if (!this.anyBlocks && !this.zones.size && !this.router.anyClosed) return false;
    // Trapped on a closed road: waits for it to open.
    if (!v.onPath && this.router.isClosed(v.link)) return true;
    if (this.heldAhead(v.track, v.s) < Infinity || this.closures.has(v.track)) return true;
    // In the queue for an incident ahead: something held, a coned-off lane, a slow zone, a closed road.
    let found = false;
    this.ahead(v, 600, (t) => (found = this.heldOn.has(t) || this.closures.has(t) || (t < this.pathBase && this.eventLink(this.laneLink[t]))));
    return found || (!v.onPath && this.zones.has(v.link));
  }

  private eventLink(link: number): boolean { return this.zones.has(link) || this.router.isClosed(link); }

  /**
   * An incident has eased (a lane reopened, a road opened): drivers queued
   * behind it start counting their wait afresh, so the gridlock breaker
   * doesn't take them away just as the queue starts to move.
   */
  resetWaits(): void {
    for (const v of this.vehicles) v.wait = 0;
  }

  /**
   * Lower the speed over part of a link (drivers slow past an incident),
   * optionally steering round it: `shift` moves passing vehicles sideways
   * (metres, right negative), easing in and out.
   */
  addZone(link: number, from: number, to: number, speed: number, owner: number, shift = 0): void {
    const z = this.zones.get(link) ?? [];
    z.push(from, to, speed, owner, shift);
    this.zones.set(link, z);
  }

  /** Sideways shift of a vehicle steering round an event at s along a link. */
  private zoneShift(link: number, s: number): number {
    const z = this.zones.get(link);
    if (!z) return 0;
    let shift = 0;
    for (let k = 0; k < z.length; k += ZONE) {
      const sh = z[k + 4];
      if (!sh) continue;
      const w = Math.min(1, Math.max(0, (s - (z[k] - 25)) / 25), Math.max(0, (z[k + 1] + 15 - s) / 15));
      if (Math.abs(sh * w) > Math.abs(shift)) shift = sh * w;
    }
    return shift;
  }

  /** Remove every speed zone an event added. */
  clearZones(owner: number): void {
    for (const [link, z] of this.zones) {
      const kept: number[] = [];
      for (let k = 0; k < z.length; k += ZONE) if (z[k + 3] !== owner) kept.push(...z.slice(k, k + ZONE));
      if (kept.length) this.zones.set(link, kept); else this.zones.delete(link);
    }
  }

  pose(v: Vehicle): { x: number; y: number; heading: number } {
    const o = this.poseInto(v);
    return { x: o[0], y: o[1], heading: o[2] };
  }

  /** Scratch for poseInto. */
  private readonly poseOut = new Float64Array(3);

  /**
   * As pose, without allocating (the worker calls this for every vehicle
   * every frame): x, y, heading in a shared array, valid until the next call.
   * The same sums as pointAt / perp / scale / add, with the segment found by
   * bisection instead of a walk along the line.
   */
  poseInto(v: Vehicle): Float64Array {
    const { links } = this.graph;
    const out = this.poseOut;
    const on = v.onPath;
    const g = on ? links.length + v.path : v.link;
    const xy = this.trackXY[g], cum = this.trackCum[g];
    const n = cum.length;
    const t = Math.max(0, Math.min(cum[n - 1], v.s));
    let lo = 1, hi = n - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < t) lo = m + 1; else hi = m; }
    const ax = xy[2 * lo - 2], ay = xy[2 * lo - 1], bx = xy[2 * lo], by = xy[2 * lo + 1];
    const segLen = cum[lo] - cum[lo - 1];
    const f = segLen > 0 ? (t - cum[lo - 1]) / segLen : 0;
    const px = ax + (bx - ax) * f, py = ay + (by - ay) * f;
    const ex = bx - ax, ey = by - ay;
    const l = Math.hypot(ex, ey) || 1;
    const dx = ex / l, dy = ey / l;
    let k: number;
    if (on) {
      out[2] = Math.atan2(dy, dx);
      // (Out overtaking over a junction: in the oncoming lane.)
      if (!v.out) { out[0] = px; out[1] = py; return out; }
      k = v.shift;
    } else {
      const shift = v.held ? v.nudge : v.shift + (this.zones.size ? this.zoneShift(v.link, v.s - v.p.length / 2) : 0);
      k = laneOffset(links[v.link], v.lane) + v.lat + shift;
      out[2] = Math.atan2(dy, dx) + (v.held ? v.skew : 0);
    }
    out[0] = px + -dy * k;
    out[1] = py + dx * k;
    return out;
  }

  /** Bridge (1), tunnel (−1) or ground (0) under the vehicle. */
  levelOf(v: Vehicle): number {
    return v.onPath ? this.graph.paths[v.path].level ?? 0 : linkLevel(this.graph.links[v.link], v.s);
  }

  /** Signal state of an approach: 'green' | 'amber' | 'red' | null when not signalled. */
  signalOf(link: number): 'green' | 'amber' | 'red' | null {
    const s = this.linkSignal[link];
    return s === GREEN ? 'green' : s === AMBER ? 'amber' : s === RED ? 'red' : null;
  }

  /** Per-link statistics for the density overlay. */
  linkStats(): LinkStats[] {
    const out = this.graph.links.map((l) => ({ vehicles: 0, meanSpeed: 0, queued: 0, _sum: 0, speed: l.speed }));
    for (const v of this.vehicles) {
      const o = out[v.onPath ? this.graph.paths[v.path].to : v.link];
      o.vehicles++;
      o._sum += v.v;
      if (v.v < 2) o.queued++;
    }
    return out.map((o) => ({ vehicles: o.vehicles, meanSpeed: o.vehicles ? o._sum / o.vehicles : o.speed, queued: o.queued }));
  }

  /**
   * Raw congestion measurements for the density overlay, per link (added to
   * the given arrays):
   *  - speed ratio: each vehicle's speed against what it could be doing there
   *    (its own pace, the limit and any bend). Vehicles slowing for the stop
   *    line or pulling away from a junction on an empty road don't count;
   *    vehicles queueing behind others do.
   *  - occupied: road space taken up (vehicle length plus a minimum gap, m).
   *  - stopped: the same, counting only vehicles at a standstill or crawling.
   */
  congestionSample(out: { ratioSum: Float64Array; ratioN: Float64Array; occupied: Float64Array; stopped: Float64Array }): void {
    for (const v of this.vehicles) {
      if (v.onPath) continue;
      const L = this.graph.links[v.link];
      const p = v.p;
      const space = p.length + p.minGap;
      out.occupied[L.id] += space;
      if (v.v < 2) out.stopped[L.id] += space;
      const dEnd = this.trackLen[v.track] - v.s;
      const { gap } = this.leader(v, 30);
      const queueing = gap < p.minGap + 6;
      // Slowing for the stop line or pulling away from a junction is not congestion.
      if (!queueing && (dEnd < 35 || (v.s < 40 && v.acc > 0.2))) continue;
      let ref = Math.min(L.speed * v.speedFactor, p.maxSpeed);
      const caps = this.linkCaps[L.id];
      for (let k = 0; k < caps.length; k += 2) {
        const d = caps[k] - v.s;
        if (d < -10) continue;
        if (d > 200) break;
        ref = Math.min(ref, Math.sqrt((caps[k + 1] * v.speedFactor) ** 2 + 2 * p.brake * 0.6 * Math.max(0, d)));
      }
      out.ratioSum[L.id] += Math.min(1, v.v / Math.max(1, ref));
      out.ratioN[L.id]++;
    }
  }

  /** Why a vehicle is held up (debugging aid): the first rule that stops it. */
  why(v: Vehicle): string {
    const { paths } = this.graph;
    const lead = this.leader(v, 30);
    if (lead.gap < v.p.minGap + 3) return 'queue';
    if (v.onPath) return 'on-path';
    const dEnd = this.trackLen[v.track] - v.s;
    if (dEnd > 15) return 'free';
    if (v.next < 0) return v.ri >= v.route.length - 1 ? 'leaving' : 'no-next';
    const P = paths[v.next];
    if (P.fromLane !== v.lane) return 'wrong-lane';
    const sig = this.linkSignal[P.from];
    if (sig === RED) return 'red';
    if (this.crossed[P.id] && !this.exitHasRoom(v, P)) return 'exit-blocked';
    const qs = this.pathConflicts[P.id], at = this.pathConflictAt[P.id];
    for (let c = 0; c < qs.length; c++) {
      const Q = paths[qs[c]];
      if (Q.to === P.to && Q.toLane === P.toLane) continue; // merges: judged by gaps (below)
      if (this.trackVeh[this.pathBase + qs[c]].some((o) => o.s - o.p.length < at[c] + 1)) return 'conflict-occupied';
      if (this.pathReserve[qs[c]] > 0) return 'conflict-reserved';
    }
    return this.mayEnter(v, dEnd) ? 'go' : 'giving-way';
  }

  /** Vehicles currently on a connector path (for tests and debugging). */
  onPath(path: number): Vehicle[] { return this.trackVeh[this.pathBase + path]; }
}

// ---- helpers -----------------------------------------------------------------------------------------

/** Intelligent Driver Model acceleration. */
export function idm(v: number, v0: number, gap: number, dv: number, p: VehicleParams): number {
  const free = v <= v0 ? 1 - (v / v0) ** 4 : -Math.min(p.brake, v - v0) / p.accel;
  if (!Number.isFinite(gap)) return p.accel * free;
  const sStar = p.minGap + Math.max(0, v * p.headway + (v * dv) / (2 * Math.sqrt(p.accel * p.brake)));
  return p.accel * (free - (sStar / Math.max(gap, 0.05)) ** 2);
}

/** Deceleration needed to be down to `vc` within `d` metres (0 when already slow enough). */
/**
 * Deceleration to be down to `vc` in `d` metres (no limit while above it is
 * still far off: drivers brake for a bend or a turn when it comes up, at a
 * steady rate of at least APPROACH_MIN; they don't creep up to it at the
 * turning speed from hundreds of metres away).
 */
/** Time (s) to get `rel` metres further on than a vehicle doing `vTarget`, overtaking at up to ~20 mph more (s). */
function passTime(rel: number, vTarget: number, v0: number, vNow: number): number {
  return rel / Math.max(3, Math.max(vNow, Math.min(v0, vTarget + 9)) - vTarget);
}

function approach(v: number, vc: number, d: number): number {
  if (v <= vc) return Infinity;
  const need = (v * v - vc * vc) / (2 * Math.max(d, 0.5));
  return need < APPROACH_MIN ? Infinity : -need;
}
const APPROACH_MIN = 0.8;

function dirAt(line: XY[], i: number): XY {
  const a = line[Math.max(0, i)], b = line[Math.min(line.length - 1, i + 1)];
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const n = Math.hypot(dx, dy) || 1;
  return [dx / n, dy / n];
}

/** Distance along `b` to where `a` first crosses it; the end of `b` when they only merge. */
export function meetAlong(a: XY[], b: XY[], cumB: number[]): number {
  for (let j = 1; j < b.length; j++) {
    const p = b[j - 1], r: XY = [b[j][0] - p[0], b[j][1] - p[1]];
    for (let i = 1; i < a.length; i++) {
      const q = a[i - 1], sv: XY = [a[i][0] - q[0], a[i][1] - q[1]];
      const den = cross(r, sv);
      if (Math.abs(den) < 1e-12) continue;
      const qp: XY = [q[0] - p[0], q[1] - p[1]];
      const t = cross(qp, sv) / den, u = cross(qp, r) / den;
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return cumB[j - 1] + t * (cumB[j] - cumB[j - 1]);
    }
  }
  return cumB[cumB.length - 1];
}

/** Speed caps at the bends of a link (vertex by vertex). */
function curveCaps(l: SimLink): Float64Array {
  const out: number[] = [];
  const { line, cum } = l;
  for (let i = 1; i < line.length - 1; i++) {
    const a = dirAt(line, i - 1), b = dirAt(line, i);
    const theta = Math.abs(Math.atan2(cross(a, b), dot(a, b)));
    if (theta < 0.03) continue;
    const r = (cum[i + 1] - cum[i - 1]) / 2 / theta;
    const vc = Math.max(4, Math.sqrt(LAT_ACCEL * r));
    if (vc < l.speed) out.push(cum[i], vc);
  }
  return Float64Array.from(out);
}
