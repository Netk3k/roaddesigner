/**
 * What every traffic event is built from: where it sits on the network
 * (re-found after every rebuild), the vehicles it draws, the emergency crews
 * that drive to it (Responder) and the helicopters that fly to it, and the
 * EventRun base class with its own clock.
 */
import { createRandom } from '../engine/random';
import type { TrafficEngine, Vehicle } from '../engine/engine';
import { AIRCRAFT_SIZE, EMERGENCY_SIZE, LIVERY, PROP_SIZE, VEHICLE_PARAMS, type AircraftKind, type DrawnKind, type EmergencyKind, type PropKind, type VehicleKind } from '../engine/vehicleTypes';
import { laneOffset, linkLevel } from '../network/build';
import { add, nearestOnLine, perp, pointAt, scale, type XY } from '../../core/geometry/polyline';
import type { LngLat } from '../../core/types';
import type { SimLink } from '../network/types';
import { TIMING_FACTOR, type TrafficEventDef, type TrafficEventStatus } from './types';

export const MPH = 0.44704;
/** An event must be within this distance (m) of a carriageway to be placed on it. */
export const PLACE_RADIUS = 20;

/** A vehicle drawn for an event that is not part of the traffic. */
export interface SceneVehicle {
  id: number;
  kind: DrawnKind;
  colour: number;
  x: number;
  y: number;
  heading: number;
  /** Flash hazard / amber beacon lights. */
  hazard: boolean;
  /** Flash blue lights (police, ambulance, fire). */
  blue?: boolean;
  /** On fire. */
  fire?: boolean;
  /** Bridge (1), tunnel (−1) or ground (0). */
  level: number;
}

/** Where an event sits on the current network. */
export interface Place {
  link: SimLink;
  /** Metres along the link. */
  s: number;
  /** The lane under the event's point (0 nearside). */
  lane: number;
}

export interface Network {
  engine: TrafficEngine;
  toLocal: (p: LngLat) => XY;
  toLngLat?: (p: XY) => LngLat;
  /** Local-metre bounds of the simulated area [x0, y0, x1, y1]. */
  bounds: [number, number, number, number];
  /** Hospitals, fire and police stations in the area. */
  stations?: Station[];
  /** Building outlines within `radius` metres of a point (to land a helicopter clear of them). */
  buildingsNear?: (centre: XY, radius: number) => XY[][];
}

/** Inside a polygon (even-odd). */
export function inside(p: XY, ring: XY[]): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
}

/** Distance from a point to a polyline (or a closed ring). */
export function distToLine(p: XY, line: XY[], closed = false): number {
  let best = Infinity;
  const n = closed ? line.length : line.length - 1;
  for (let i = 0; i < n; i++) {
    const a = line[i], b = line[(i + 1) % line.length];
    const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2));
    best = Math.min(best, Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy));
  }
  return best;
}

/**
 * Open ground for a helicopter to land near a point beside a road: the first
 * of a spread of spots (nearest first, the near side of the road first) at
 * least 12 m from any building and 15 m from any road. Null if none.
 */
export function landingSite(net: Network, at: XY, dir: XY): XY | null {
  const left = perp(dir);
  const buildings = net.buildingsNear?.(at, 200) ?? [];
  const roads = net.engine.graph.links.filter((L) => L.line.some((q) => Math.abs(q[0] - at[0]) < 400 && Math.abs(q[1] - at[1]) < 400));
  for (const off of [35, 50, 70, 90, 120, 150]) {
    for (const side of [1, -1]) {
      for (const along of [0, 30, -30, 60, -60]) {
        const p = add(add(at, scale(left, off * side)), scale(dir, along));
        if (buildings.some((b) => inside(p, b) || distToLine(p, b, true) < 12)) continue;
        if (roads.some((L) => distToLine(p, L.line) < 15 + (L.lanes * L.laneWidth) / 2)) continue;
        return p;
      }
    }
  }
  return null;
}

/** Find the carriageway under a point: the link whose lanes contain it (or come nearest). */
export function placeOn(links: SimLink[], p: XY): Place | null {
  let best: Place | null = null, bestD = PLACE_RADIUS;
  for (const L of links) {
    if (L.length < 25) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of L.line) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
    const m = PLACE_RADIUS + 30;
    if (p[0] < x0 - m || p[0] > x1 + m || p[1] < y0 - m || p[1] > y1 + m) continue;
    const n = nearestOnLine(L.line, p, L.cum);
    const { dir } = pointAt(L.line, n.along, L.cum);
    // Signed offset, left of travel positive.
    const lat = (p[0] - n.point[0]) * -dir[1] + (p[1] - n.point[1]) * dir[0];
    const half = (L.lanes * L.laneWidth) / 2;
    const d = Math.max(0, Math.abs(lat) - half) + (n.along <= 0 || n.along >= L.length ? 5 : 0);
    if (d < bestD || (d === bestD && best && Math.abs(lat) < half)) {
      bestD = d;
      const lane = Math.min(L.lanes - 1, Math.max(0, Math.round((L.lanes - 1) / 2 - lat / L.laneWidth)));
      best = { link: L, s: Math.min(L.length - 8, Math.max(12, n.along)), lane };
    }
  }
  return best;
}

/** Scene vehicles (and props) one event can draw. */
export const SCENE_SLOTS = 1024;
/** Id of an event's k-th scene vehicle (clear of traffic vehicle ids). */
export function sceneId(event: number, k: number): number { return 1e8 + event * SCENE_SLOTS + k; }

/** Length of any drawn vehicle or prop. */
export function lengthOf(kind: DrawnKind): number {
  if (kind in EMERGENCY_SIZE) return EMERGENCY_SIZE[kind as EmergencyKind].length;
  if (kind in PROP_SIZE) return PROP_SIZE[kind as PropKind].length;
  if (kind in AIRCRAFT_SIZE) return AIRCRAFT_SIZE[kind as AircraftKind].length;
  return VEHICLE_PARAMS[kind as VehicleKind].length;
}

/**
 * The other half of a single carriageway: the link of the same road going
 * the other way, alongside the place (null on one-way roads, dual
 * carriageways and roundabouts).
 */
export function oppositeOf(net: Network, place: Place): Place | null {
  const { link } = place;
  // (A designed dual carriageway is one two-way edge too, but its carriageways are apart.)
  if (link.spec.oneway !== 0 || link.spec.dual || link.ring) return null;
  const p = pointAt(link.line, place.s, link.cum);
  let best: Place | null = null, bestD = link.spec.width / 2 + 2;
  for (const L of net.engine.graph.links) {
    if (L.edge !== link.edge || L.id === link.id || L.ring) continue;
    const n = nearestOnLine(L.line, p.point, L.cum);
    const d = pointAt(L.line, n.along, L.cum).dir;
    if (d[0] * p.dir[0] + d[1] * p.dir[1] > -0.5) continue;
    const dist = Math.hypot(n.point[0] - p.point[0], n.point[1] - p.point[1]);
    if (dist < bestD) { bestD = dist; best = { link: L, s: Math.min(L.length - 1, Math.max(1, n.along)), lane: 0 }; }
  }
  return best;
}

/** Metres along a link of the point nearest to a point at s along another (same place, other carriageway). */
export function across(from: SimLink, s: number, to: SimLink): number {
  return nearestOnLine(to.line, pointAt(from.line, s, from.cum).point, to.cum).along;
}

// ---- emergency services -----------------------------------------------------------------------------

/** An emergency-service base on the map (hospital, fire station, police station). */
export interface Station {
  kind: 'hospital' | 'fire' | 'police';
  name: string;
  at: LngLat;
  /** In the network's metres. */
  xy: XY;
}

export const BASE_OF: Record<EmergencyKind, Station['kind']> = { ambulance: 'hospital', fire: 'fire', police: 'police' };
/** Minutes from the call to setting off from a station. */
export const TURNOUT: Record<EmergencyKind, [number, number]> = { police: [0.5, 1], ambulance: [1, 2], fire: [1, 1.5] };
/** Minutes from the call to arriving from beyond the area (no station near enough). */
export const FROM_EDGE: Record<EmergencyKind, [number, number]> = { police: [5, 10], ambulance: [8, 12], fire: [10, 15] };
/** A station further than this from the incident (s on blue lights) is out of range. */
export const STATION_RANGE = 480;
/** A station is joined to the nearest road within this distance (m). */
export const STATION_SNAP = 250;
/** Speed (m/s) of moving about on scene (into a parking spot, past the wreckage). */
export const SCENE_PACE = 3;
/** Scene ids of an event's responders start here (its own vehicles and props are below). */
export const RESPONDER_IDS = 960;

/**
 * The roads by a point (a station's own road, both directions): every link
 * within 20 m of the nearest one, which is within `radius`, nearest first.
 * Not motorways, slip roads or roundabouts.
 */
export function roadsNear(links: SimLink[], p: XY, radius: number): { link: number; s: number; d: number }[] {
  const out: { link: number; s: number; d: number }[] = [];
  for (const L of links) {
    if (L.length < 15 || L.ring || L.spec.ramp || L.spec.roadClass === 'motorway') continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of L.line) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
    if (p[0] < x0 - radius || p[0] > x1 + radius || p[1] < y0 - radius || p[1] > y1 + radius) continue;
    const n = nearestOnLine(L.line, p, L.cum);
    const d = Math.hypot(n.point[0] - p[0], n.point[1] - p[1]);
    if (d < radius) out.push({ link: L.id, s: Math.min(L.length - 2, Math.max(2, n.along)), d });
  }
  out.sort((a, b) => a.d - b.d);
  return out.filter((r) => r.d < out[0].d + 20);
}

/** What a responder needs from the event it attends. */
export interface Callout {
  net: Network;
  place: Place;
  /** Blue-light times (s) from every link to the event's link. */
  times: () => Float64Array;
  minutes: (lo: number, hi: number) => number;
  number: number;
}

/** Where a responder parks: metres from the event's place along its link, sideways offset (left +), angle. */
export interface Slot { ds: number; lat: number; skew?: number }

export type ResponderState = 'called' | 'driving' | 'scene' | 'departing' | 'leaving' | 'gone';

/**
 * One emergency vehicle answering an event. It sets off from the nearest
 * station of its service (an ambulance from a hospital) when one is within
 * a few minutes, otherwise it enters at the edge of the area on the quickest
 * route, timed to arrive about when a crew from further away would. It drives
 * there as traffic on blue lights (traffic makes way), then leaves the
 * traffic and moves into its parking spot on scene. Leaving, it joins the
 * traffic again: back to its station, to hospital (on blue lights or not), or
 * out of the area. If it can't get there (no route, no room to set off) it
 * turns up on scene at about the time it should have.
 */
export class Responder {
  state: ResponderState = 'called';
  /** Event clock when it got there (Infinity: not yet). */
  arrivedAt = Infinity;
  /** Expected arrival (event clock). */
  eta = Infinity;
  private departAt = Infinity;
  private giveUpAt = Infinity;
  private station: Station | null = null;
  private v: Vehicle | null = null;
  /** Last position while driving (lon/lat: kept across rebuilds). */
  private last: LngLat | null = null;
  /** On scene: metres from the place along its link, sideways offset, angle to the road. */
  private pos = { ds: 0, lat: 0, h: 0 };
  private path: [number, number][] = [];
  private pathKey = '';
  private goal: { to: 'hospital' | 'base' | 'exit'; siren: boolean } = { to: 'exit', siren: false };
  private departWait = 0;

  constructor(readonly kind: EmergencyKind, private readonly index: number) {}

  get arrived(): boolean { return this.arrivedAt < Infinity; }
  /** Parked on scene (drawn by the event). */
  get onScene(): boolean { return this.state === 'scene' || this.state === 'departing'; }
  get vehicle(): Vehicle | null { return this.v; }
  /** Where it set off from ('' from beyond the area). */
  get from(): string { return this.station?.name ?? ''; }
  /** Expected arrival, or when it got there. */
  arrival(now: number): number { return this.arrived ? this.arrivedAt : Math.max(now, this.eta); }

  /** Decide where it comes from and when it sets off (once). */
  plan(c: Callout, now: number, quick = false): void {
    if (this.eta < Infinity) return;
    const turnout = quick ? 5 : c.minutes(...TURNOUT[this.kind]);
    const st = this.nearestStation(c);
    if (st) {
      this.station = st.station;
      this.departAt = now + turnout;
      this.eta = this.departAt + st.travel;
    } else {
      const e = this.edge(c);
      const want = now + c.minutes(...FROM_EDGE[this.kind]);
      if (e) {
        this.departAt = Math.max(now + turnout, want - e.travel);
        this.eta = this.departAt + e.travel;
      } else this.eta = want;
    }
    this.giveUpAt = Number.isFinite(this.departAt) ? this.eta + Math.max(240, (this.eta - now) * 0.75) : this.eta;
  }

  /** Set off now from a given spot (a patrol car already behind the vehicle it stops). */
  planFrom(now: number, from: { link: number; s: number }): void {
    this.start = from;
    this.departAt = now; this.eta = now + 30; this.giveUpAt = now + 600;
  }
  private start: { link: number; s: number } | null = null;

  /** Take over a police car already on the road (one that was chasing): it drives to its slot from where it is. */
  adopt(c: Callout, v: Vehicle, slot: Slot, now: number): void {
    this.v = v;
    this.state = 'driving';
    this.departAt = now; this.eta = now + 20; this.giveUpAt = now + 300;
    c.net.engine.setChase(v, false);
    if (!v.siren) c.net.engine.setSiren(v, true);
    c.net.engine.sendTo(v, { link: c.place.link.id, s: this.destS(c, slot) });
    this.remember(c, v);
  }

  private nearestStation(c: Callout): { station: Station; travel: number } | null {
    let best: { station: Station; travel: number } | null = null;
    for (const st of c.net.stations ?? []) {
      if (st.kind !== BASE_OF[this.kind]) continue;
      const r = this.setOff(c, st.xy);
      if (r && r.travel < STATION_RANGE && (!best || r.travel < best.travel)) best = { station: st, travel: r.travel };
    }
    return best;
  }

  /** The quickest way onto the road from a station: whichever direction of its road leads to the event soonest. */
  private setOff(c: Callout, xy: XY): { link: number; s: number; travel: number } | null {
    const times = c.times(), links = c.net.engine.graph.links;
    let best: { link: number; s: number; travel: number } | null = null;
    for (const r of roadsNear(links, xy, STATION_SNAP)) {
      const travel = Math.max(20, times[r.link] - (r.s / Math.max(1, links[r.link].speed)) * 0.75);
      if (Number.isFinite(travel) && (!best || travel < best.travel)) best = { link: r.link, s: r.s, travel };
    }
    return best;
  }

  private edge(c: Callout): { link: number; s: number; travel: number } | null {
    const times = c.times();
    let best: { link: number; s: number; travel: number } | null = null;
    for (const e of c.net.engine.entryLinks) if (Number.isFinite(times[e]) && (!best || times[e] < best.travel)) best = { link: e, s: 0, travel: times[e] };
    return best;
  }


  private destS(c: Callout, slot: Slot): number {
    const L = c.place.link;
    return Math.min(L.length - 1, Math.max(5, c.place.s + slot.ds));
  }

  private slotXY(c: Callout, slot: Slot): XY {
    const L = c.place.link;
    const { point, dir } = pointAt(L.line, Math.min(L.length, Math.max(0, c.place.s + slot.ds)), L.cum);
    return add(point, scale(perp(dir), slot.lat));
  }

  private remember(c: Callout, v: Vehicle): void {
    if (!c.net.toLngLat) return;
    const p = c.net.engine.pose(v);
    this.last = c.net.toLngLat([p.x, p.y]);
  }

  update(c: Callout, slot: Slot, now: number, dt: number): void {
    const eng = c.net.engine;
    switch (this.state) {
      case 'called': {
        if (now >= this.giveUpAt) { this.appear(slot, now); break; }
        if (now < this.departAt) break;
        const from = this.start ?? (this.station ? this.setOff(c, c.net.toLocal(this.station.at)) : this.edge(c));
        if (!from) { this.giveUpAt = Math.min(this.giveUpAt, this.eta); break; }
        this.v = eng.dispatch(this.kind, from, { link: c.place.link.id, s: this.destS(c, slot) }, true);
        if (this.v) this.state = 'driving';
        break;
      }
      case 'driving': {
        const v = this.v;
        if (!v || !eng.has(v)) { this.v = null; this.appear(slot, now); break; }
        this.remember(c, v);
        // (A car taken over on the road may still be heading elsewhere.)
        if (v.route[v.route.length - 1] !== c.place.link.id) eng.sendTo(v, { link: c.place.link.id, s: this.destS(c, slot) });
        v.dest = this.destS(c, slot);
        const p = eng.pose(v), q = this.slotXY(c, slot);
        const away = Math.hypot(p.x - q[0], p.y - q[1]);
        if (v.reached || (v.wait > 25 && away < 300)) this.arrive(c, now);
        else if (now > this.giveUpAt + 900) { eng.take(v); this.v = null; this.appear(slot, now); }
        break;
      }
      case 'scene':
      case 'departing':
        this.glide(c, slot, dt);
        if (this.state === 'departing') this.depart(c, dt);
        break;
      case 'leaving': {
        const v = this.v;
        if (!v || !eng.has(v)) { this.v = null; this.state = 'gone'; break; }
        this.remember(c, v);
        if (v.reached) { eng.take(v); this.v = null; this.state = 'gone'; }
        break;
      }
    }
  }

  /** Got there: off the road, onto the scene where it stopped. */
  private arrive(c: Callout, now: number): void {
    const v = this.v!, L = c.place.link, eng = c.net.engine;
    const p = eng.pose(v);
    const n = nearestOnLine(L.line, [p.x, p.y], L.cum);
    const { dir } = pointAt(L.line, n.along, L.cum);
    const lat = (p.x - n.point[0]) * -dir[1] + (p.y - n.point[1]) * dir[0];
    this.pos = { ds: n.along - c.place.s, lat, h: 0 };
    eng.take(v);
    this.v = null;
    this.state = 'scene';
    this.arrivedAt = now;
    this.pathKey = '';
  }

  private appear(slot: Slot, now: number): void {
    this.pos = { ds: slot.ds, lat: slot.lat, h: slot.skew ?? 0 };
    this.state = 'scene';
    this.arrivedAt = now;
    this.pathKey = '';
  }

  /** Move about on scene towards its slot: past the wreckage along the edge of the road, then in. */
  private glide(c: Callout, slot: Slot, dt: number): void {
    const key = `${Math.round(slot.ds)}/${slot.lat.toFixed(1)}`;
    const P = this.pos;
    if (key !== this.pathKey) {
      this.pathKey = key;
      if (Math.abs(slot.ds - P.ds) > 12) {
        const L = c.place.link, w = L.laneWidth;
        const near = laneOffset(L, 0) + w * 0.9, off = laneOffset(L, L.lanes - 1) - w * 0.9;
        const edge = Math.abs(P.lat - near) <= Math.abs(P.lat - off) ? near : off;
        this.path = [[P.ds, edge], [slot.ds, edge], [slot.ds, slot.lat]];
      } else this.path = [[slot.ds, slot.lat]];
    }
    let step = SCENE_PACE * dt;
    while (step > 0 && this.path.length) {
      const [ts, tl] = this.path[0];
      const dd = ts - P.ds, dl = tl - P.lat, d = Math.hypot(dd, dl);
      if (d > 0.05) P.h = Math.max(-0.7, Math.min(0.7, Math.atan2(dl, Math.max(Math.abs(dd), 1.5)) * (dd < 0 ? -1 : 1)));
      if (d <= step) { P.ds = ts; P.lat = tl; step -= d; this.path.shift(); }
      else { P.ds += (dd / d) * step; P.lat += (dl / d) * step; step = 0; }
    }
    if (!this.path.length) {
      const want = slot.skew ?? 0;
      P.h += Math.sign(want - P.h) * Math.min(Math.abs(want - P.h), 0.5 * dt);
    }
  }

  /** Time to go: back to its station, to hospital or out of the area. */
  leave(eng: TrafficEngine, to: 'hospital' | 'base' | 'exit', siren: boolean): void {
    if (this.state === 'called') { this.state = 'gone'; return; }
    if (this.state === 'driving') { if (this.v && eng.has(this.v)) eng.take(this.v); this.v = null; this.state = 'gone'; return; }
    if (this.state !== 'scene') return;
    this.goal = { to, siren };
    this.state = 'departing';
    this.departWait = 0;
  }

  private depart(c: Callout, dt: number): void {
    this.departWait += dt;
    const eng = c.net.engine;
    let st: Station | null = null;
    if (this.goal.to === 'base') st = this.station;
    else if (this.goal.to === 'hospital') {
      const here = this.slotXY(c, { ds: this.pos.ds, lat: 0 });
      let bestD = Infinity;
      for (const h of c.net.stations ?? []) {
        if (h.kind !== 'hospital') continue;
        const d = Math.hypot(h.xy[0] - here[0], h.xy[1] - here[1]);
        if (d < bestD) { bestD = d; st = h; }
      }
    }
    const L = c.place.link;
    const s = Math.min(L.length - 1, Math.max(1, c.place.s + this.pos.ds));
    const from = { link: L.id, s };
    // To the station's road (whichever direction can be reached), or out of the area.
    const targets: ({ link: number; s: number } | null)[] = st ? roadsNear(eng.graph.links, c.net.toLocal(st.at), STATION_SNAP) : [];
    targets.push(null);
    for (const to of targets) {
      const v = eng.dispatch(this.kind, from, to, this.goal.siren);
      if (v) { this.v = v; this.state = 'leaving'; this.remember(c, v); return; }
    }
    if (this.departWait > 90) this.state = 'gone';
  }

  /** A new network: the vehicle on the road went with the old one; put it back where it was. */
  reattach(c: Callout, slot: Slot): void {
    this.start = null;
    if (this.state !== 'driving' && this.state !== 'leaving') return;
    const eng = c.net.engine;
    this.v = null;
    const at = this.last ? placeOn(eng.graph.links, c.net.toLocal(this.last)) : null;
    if (this.state === 'driving') {
      this.v = at ? eng.dispatch(this.kind, { link: at.link.id, s: at.s }, { link: c.place.link.id, s: this.destS(c, slot) }, true) : null;
      if (!this.v) { this.state = 'called'; this.departAt = 0; this.giveUpAt = 0; }
    } else {
      this.v = at ? eng.dispatch(this.kind, { link: at.link.id, s: at.s }, null, this.goal.siren) : null;
      if (!this.v) this.state = 'gone';
    }
  }

  /** The event was removed: off the road at once. */
  abandon(eng: TrafficEngine | null): void {
    if (this.v && eng?.has(this.v)) eng.take(this.v);
    this.v = null;
    this.state = 'gone';
  }

  /** Draw it parked on scene, blue lights on. */
  draw(c: Callout, out: SceneVehicle[], lights = true): void {
    if (!this.onScene) return;
    const L = c.place.link;
    const s = Math.min(L.length, Math.max(0, c.place.s + this.pos.ds));
    const { point, dir } = pointAt(L.line, s, L.cum);
    const q = add(point, scale(perp(dir), this.pos.lat));
    out.push({ id: sceneId(c.number, RESPONDER_IDS + this.index), kind: this.kind, colour: 0, x: q[0], y: q[1], heading: Math.atan2(dir[1], dir[0]) + this.pos.h, hazard: false, blue: lights, level: linkLevel(L, s) });
  }
}

/** Helicopter cruise speed (m/s) and the time of the visible part of a flight in or out (s). */
export const HELI_SPEED = 60;
export const HELI_FLIGHT = 55;

/**
 * An air ambulance: flies in (seen for the last few kilometres), lands on
 * its pad (the closed carriageway beyond a serious collision, or a field
 * beside the road), keeps its rotor turning for a minute, waits with it
 * stopped, then lifts off and flies away. Drawn only: it is not traffic.
 */
export class Helicopter {
  state: 'called' | 'inbound' | 'landed' | 'outbound' | 'gone' = 'called';
  arrivedAt = Infinity;
  leaveAt = Infinity;
  /** Direction it comes from (radians, world). */
  private inFrom: number;
  private outTo: number;

  constructor(readonly eta: number, readonly stay: number, bearing: number, private readonly index: number, private readonly livery: number = LIVERY.airAmbulance) {
    this.inFrom = bearing;
    this.outTo = bearing;
  }

  /** Planned time it leaves (Infinity until it has landed, unless estimating). */
  leaving(estimate: boolean): number { return this.leaveAt < Infinity ? this.leaveAt : estimate ? this.eta + this.stay : Infinity; }

  /** Fly back towards a hospital (or the way it came). */
  headFor(dir: number | null): void { if (dir !== null) this.outTo = dir; }

  update(now: number): void {
    if (this.state === 'called' && now >= this.eta - HELI_FLIGHT) this.state = 'inbound';
    if (this.state === 'inbound' && now >= this.eta) { this.state = 'landed'; this.arrivedAt = now; this.leaveAt = now + this.stay; }
    if (this.state === 'landed' && now >= this.leaveAt) this.state = 'outbound';
    if (this.state === 'outbound' && now >= this.leaveAt + HELI_FLIGHT) this.state = 'gone';
  }

  /** Leave early (the event is over or removed). */
  goNow(now: number): void {
    if (this.state === 'called' || this.state === 'inbound') this.state = 'gone';
    else if (this.state === 'landed') { this.leaveAt = Math.min(this.leaveAt, now); this.state = 'outbound'; }
  }

  draw(pad: XY, padLevel: number, now: number, number: number, out: SceneVehicle[]): void {
    let x = pad[0], y = pad[1], h = this.inFrom + Math.PI, alt = 0;
    const D = HELI_SPEED * HELI_FLIGHT * 0.9;
    if (this.state === 'inbound') {
      const u = Math.min(1, Math.max(0, 1 - (this.eta - now) / HELI_FLIGHT));
      const e = 1 - (1 - u) * (1 - u);
      x += Math.cos(this.inFrom) * D * (1 - e); y += Math.sin(this.inFrom) * D * (1 - e);
      alt = u < 0.6 ? 7 : Math.max(1, Math.round(7 - ((u - 0.6) / 0.4) * 6));
    } else if (this.state === 'landed') {
      alt = now - this.arrivedAt < 60 || this.leaveAt - now < 45 ? 1 : 0;
    } else if (this.state === 'outbound') {
      const u = Math.min(1, Math.max(0, (now - this.leaveAt) / HELI_FLIGHT));
      h = this.outTo;
      x += Math.cos(this.outTo) * D * u * u; y += Math.sin(this.outTo) * D * u * u;
      alt = Math.min(7, 1 + Math.round((u / 0.3) * 6));
    } else return;
    out.push({ id: sceneId(number, RESPONDER_IDS + 40 + this.index), kind: 'helicopter', colour: this.livery * 8 + alt, x, y, heading: h, hazard: false, blue: false, level: alt >= 2 ? 1 : padLevel });
  }
}

/** One running event. */
export abstract class EventRun {
  elapsed = 0;
  done = false;
  place: Place | null = null;
  state: TrafficEventStatus['state'] = 'outside';
  protected net: Network | null = null;
  protected rnd: () => number;
  constructor(public def: TrafficEventDef) { this.rnd = createRandom(def.seed); }

  /** Put the event onto a (new) network. */
  attach(net: Network): void {
    this.net = net;
    this.timesCache = null;
    // Crews still driving off went with the old network.
    if (this.done) { this.abandon(); return; }
    const p = net.toLocal(this.def.at);
    const [x0, y0, x1, y1] = net.bounds;
    if (p[0] < x0 || p[0] > x1 || p[1] < y0 || p[1] > y1) { this.place = null; this.state = 'outside'; return; }
    this.place = placeOn(net.engine.graph.links, p);
    this.state = this.place ? (this.def.paused ? 'paused' : 'active') : 'unplaced';
    if (this.place) this.apply();
  }

  /** Before the network is replaced: forget it (its engine goes with it). */
  detach(): void {
    this.net = null;
    this.place = null;
    this.state = 'outside';
  }

  update(dt: number): void {
    if (!this.place || !this.net) return;
    if (this.done) {
      // Over, but crews are still driving off (or flying away).
      if (this.lingering) { this.elapsed += dt; this.tickCrew(dt); }
      return;
    }
    this.state = this.def.paused ? 'paused' : 'active';
    if (!this.def.paused) this.elapsed += dt;
    // Crews on the road keep going while the event is paused (the traffic does).
    this.tickCrew(dt);
    if (this.def.paused) return;
    this.step(dt);
  }

  // ---- emergency services attending ----

  /** Emergency vehicles called to the event. */
  get responders(): Responder[] { return []; }
  get helicopters(): Helicopter[] { return []; }
  protected timesCache: Float64Array | null = null;

  protected callout(): Callout {
    return {
      net: this.net!, place: this.place!, number: this.def.number,
      minutes: (lo, hi) => this.minutes(lo, hi),
      times: () => (this.timesCache ??= this.net!.engine.emergencyTimesTo(this.place!.link.id)),
    };
  }

  /** Where a responder parks. */
  protected slotOf(_r: Responder): Slot { return { ds: 0, lat: 0 }; }

  /** Where a helicopter lands. */
  protected padOf(_h: Helicopter): { xy: XY; level: number } {
    const L = this.place!.link;
    return { xy: pointAt(L.line, this.place!.s, L.cum).point, level: 0 };
  }

  private tickCrew(dt: number): void {
    const crew = this.responders, air = this.helicopters;
    if (!crew.length && !air.length) return;
    const c = this.callout();
    for (const r of crew) r.update(c, this.slotOf(r), this.elapsed, dt);
    for (const h of air) h.update(this.elapsed);
  }

  /** Crews still on their way out, after the event is over. */
  get lingering(): boolean {
    return this.responders.some((r) => r.state !== 'gone') || this.helicopters.some((h) => h.state === 'outbound' || h.state === 'landed');
  }

  /** The event was removed: its crews leave the road at once. */
  abandon(): void {
    for (const r of this.responders) r.abandon(this.net?.engine ?? null);
    for (const h of this.helicopters) h.goNow(Infinity);
  }

  /** Crews parked on scene and helicopters. */
  drawCrew(out: SceneVehicle[]): void {
    if (!this.place || !this.net) return;
    const crew = this.responders, air = this.helicopters;
    if (!crew.length && !air.length) return;
    const c = this.callout();
    for (const r of crew) r.draw(c, out);
    for (const h of air) { const p = this.padOf(h); h.draw(p.xy, p.level, this.elapsed, this.def.number, out); }
  }

  /** Remove the event's effects from the network (event deleted or cleared). */
  abstract clear(): void;
  protected abstract apply(): void;
  protected abstract step(dt: number): void;
  abstract phase(): string;
  abstract remaining(): number | null;
  abstract blocked(): [number, number] | undefined;
  abstract scene(out: SceneVehicle[]): void;

  status(): TrafficEventStatus {
    return {
      id: this.def.id,
      state: this.done ? 'done' : this.state,
      phase: this.done ? 'Cleared' : this.state === 'outside' ? 'Outside the traffic area' : this.state === 'unplaced' ? 'No road here' : this.phase(),
      elapsed: this.elapsed,
      remaining: this.done ? 0 : this.remaining(),
      blocked: this.done ? undefined : this.blocked(),
    };
  }

  protected minutes(lo: number, hi: number): number {
    return (lo + this.rnd() * (hi - lo)) * 60 * TIMING_FACTOR[this.def.timing];
  }
}
