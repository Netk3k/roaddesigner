/**
 * Road traffic collisions (minor shunts and serious crashes that close the
 * road), and the single-vehicle crash at the end of a police pursuit.
 */
import type { Vehicle } from '../engine/engine';
import { EMERGENCY_SIZE, type DrawnKind, type VehicleKind } from '../engine/vehicleTypes';
import { laneOffset, linkLevel } from '../network/build';
import { add, perp, pointAt, scale, type XY } from '../../core/geometry/polyline';
import type { TrafficEventDef } from './types';
import { MPH, type SceneVehicle, type Place, sceneId, lengthOf, oppositeOf, type Station, type Slot, Responder, Helicopter, EventRun } from './crew';

/** A traffic vehicle an event holds: a crashed vehicle, or one stopped behind a serious crash. */
export interface Blocker {
  role: 'crash' | 'witness';
  /** On the opposite carriageway of a single-carriageway road. */
  opp: boolean;
  lane: number;
  /** Front of the vehicle, metres from the event's place along its link. */
  ds: number;
  kind: VehicleKind;
  colour: number;
  skew: number;
  nudge: number;
  v: Vehicle | null;
  /** Placed (or found) yet. */
  found: boolean;
}

/** A crashed vehicle no longer in the traffic (moved aside, or traffic now edges round it). */
export interface Wreck { ds: number; lat: number; skew: number; kind: VehicleKind; colour: number }

export type CollisionStage = 'crash' | 'closed' | 'through' | 'recovery' | 'reopen' | 'aside' | 'done';

/**
 * The single-vehicle crash that ends a police pursuit: the car (stopped
 * against the barrier or central reserve, already held by the event) and the
 * patrol cars that were chasing it.
 */
export interface PursuitCrash { wreck: Vehicle; police: Vehicle[] }

/**
 * A road traffic collision.
 *
 * Minor: a shunt in the lane under the event's point. The vehicles block the
 * lane (traffic merges past; on a single carriageway it waits a few minutes,
 * then edges round), then are moved onto the hard shoulder or verge to wait
 * for recovery. On motorways and trunk roads traffic officers attend first
 * (a police car on blue lights). 15–45 minutes in all.
 *
 * Serious: two or three vehicles across the carriageway and every lane
 * stopped (both directions on a single carriageway). Police, ambulance and
 * fire crews are sent on blue lights from their nearest stations (or from
 * beyond the area) and drive there through the queue as traffic makes way.
 * Once the police get there the road is closed: traffic heading for it is
 * sent another way, while what is already past the last junction is
 * trapped. An air ambulance may land beyond the wreckage. About half an hour
 * after the ambulance and fire crews arrive trapped traffic is let past the
 * scene, then the wreckage is recovered and the road cleared: 1–2 hours.
 */
export class CollisionRun extends EventRun {
  private serious: boolean;
  /** Durations (s): ambulance on scene, until trapped traffic goes past, recovery, clearing, … */
  private d = { stay: 0, through: 0, recovery: 0, end: 0, aside: 0, asideAt: 0, squeeze: 0, minorEnd: 0, investigate: 0, work: 0, lane: 0 };
  /** The end of a pursuit (see PursuitCrash): one car, collision investigation, lanes reopened one at a time. */
  private solo: PursuitCrash | null;
  /** The patrol cars that were chasing (pursuit crash). */
  private chasers: Responder[] = [];
  /** Lanes open again (reopening stage). */
  private reopened = 0;
  private timed = false;
  private stage: CollisionStage = 'crash';
  private blockers: Blocker[] = [];
  private wrecks: Wreck[] | null = null;
  private lane0 = 0;
  private involved: number[] = [];
  /** Front of the crash, metres from the event's place. */
  private front = 0;
  private opp: Place | null = null;
  private motorway = false;
  /** Attended by traffic officers (minor collisions on motorways and trunk roads). */
  private officers = false;
  private crashed = false;
  private police: Responder | null = null;
  private amb: Responder | null = null;
  private fire: Responder | null = null;
  private heli: Helicopter | null = null;

  constructor(def: TrafficEventDef, solo: PursuitCrash | null = null) {
    super(def);
    this.solo = solo;
    this.serious = !!solo || def.collision?.severity === 'serious';
  }

  private get single(): boolean { return this.place!.link.lanes === 1; }

  get responders(): Responder[] { return [this.police, this.amb, this.fire, ...this.chasers].filter((r): r is Responder => !!r); }
  get helicopters(): Helicopter[] { return this.heli ? [this.heli] : []; }

  protected apply(): void {
    if (this.solo && !this.timed) { this.applySolo(); return; }
    const { link } = this.place!;
    this.opp = this.findOpposite();
    if (!this.timed) {
      this.timed = true;
      this.motorway = link.spec.roadClass === 'motorway' && !link.spec.ramp;
      this.lane0 = this.place!.lane;
      this.involved = [this.lane0];
      if (this.serious && link.lanes >= 3) this.involved.push(this.lane0 + 1 < link.lanes ? this.lane0 + 1 : this.lane0 - 1);
      // Room downstream of the crash for the emergency vehicles (a serious one) or to move past.
      const room = this.serious ? 45 : 15;
      if (link.length > room + 20) this.place!.s = Math.min(this.place!.s, link.length - room);
      const m = (lo: number, hi: number) => this.minutes(lo, hi);
      const d = this.d;
      if (this.serious) {
        this.police = new Responder('police', 0);
        this.amb = new Responder('ambulance', 1);
        this.fire = new Responder('fire', 2);
        d.stay = m(20, 30);
        d.through = m(20, 30);
        d.recovery = m(15, 25);
        d.end = m(15, 30);
        const air = this.def.collision?.air ?? 'maybe';
        if (air === 'yes' || (air === 'maybe' && this.rnd() < 0.5)) this.heli = new Helicopter(m(10, 18), m(15, 25), this.rnd() * 2 * Math.PI, 0);
      } else {
        this.officers = link.lanes >= 2 && (this.motorway || link.spec.roadClass === 'trunk');
        if (this.officers) this.police = new Responder('police', 0);
        d.aside = m(5, 10);
        d.asideAt = m(5, 12);
        d.squeeze = m(2, 4);
        d.minorEnd = m(10, 20);
      }
      const c = this.callout();
      for (const r of this.responders) r.plan(c, this.elapsed);
      if (this.heli) this.heli.headFor(this.hospitalBearing());
    } else {
      const c = this.callout();
      for (const r of this.responders) r.reattach(c, this.slotOf(r));
    }
    if (!this.crashed) this.crash();
    else {
      // A new network: put the held vehicles back where they were.
      for (const b of this.blockers) { b.v = null; if (b.found) this.restore(b); }
    }
    this.effects();
  }

  /** A pursuit's crash: the wrecked car is there already, the patrol cars right behind it. */
  private applySolo(): void {
    const solo = this.solo!, eng = this.net!.engine, P = this.place!;
    this.timed = true;
    this.opp = this.findOpposite();
    this.motorway = P.link.spec.roadClass === 'motorway' && !P.link.spec.ramp;
    const m = (lo: number, hi: number) => this.minutes(lo, hi);
    const d = this.d;
    d.stay = m(20, 30);
    d.through = m(20, 30);
    d.investigate = m(50, 70);
    d.recovery = m(10, 20);
    d.work = m(10, 20);
    d.lane = m(2, 4);
    // More police (a traffic unit for the investigation), the ambulance and the fire service.
    this.police = new Responder('police', 0);
    this.amb = new Responder('ambulance', 1);
    this.fire = new Responder('fire', 2);
    const c = this.callout();
    for (const r of this.responders) r.plan(c, this.elapsed);
    // The wreck (still in this network's traffic, or lost with an old one: put back where it stopped).
    const w = solo.wreck, live = eng.has(w) && !w.onPath && w.link === P.link.id;
    this.crashed = true;
    this.lane0 = live ? w.lane : P.lane;
    this.involved = [this.lane0];
    if (live) P.s = w.s;
    this.front = 0;
    this.blockers.push({ role: 'crash', opp: false, lane: this.lane0, ds: 0, kind: w.kind, colour: w.id % 8, skew: w.skew, nudge: w.nudge, v: live ? w : null, found: true });
    if (!live) this.restore(this.blockers[0]);
    // Every other lane stops (both ways on a single carriageway).
    for (let l = 0; l < P.link.lanes; l++) if (l !== this.lane0) this.blockers.push(this.pending(l, false));
    if (this.opp) for (let l = 0; l < this.opp.link.lanes; l++) this.blockers.push(this.pending(l, true));
    this.findWitnesses();
    // The patrol cars pull up behind the wreck.
    const cars = solo.police.filter((v) => eng.has(v));
    this.chasers = cars.map((_, i) => new Responder('police', 3 + i));
    cars.forEach((v, i) => this.chasers[i].adopt(c, v, this.slotOf(this.chasers[i]), this.elapsed));
    this.effects();
  }

  /** Direction (world) from the scene to the nearest hospital, if there is one. */
  private hospitalBearing(): number | null {
    const L = this.place!.link, here = pointAt(L.line, this.place!.s, L.cum).point;
    let best: Station | null = null, bestD = Infinity;
    for (const st of this.net!.stations ?? []) {
      if (st.kind !== 'hospital') continue;
      const d = Math.hypot(st.xy[0] - here[0], st.xy[1] - here[1]);
      if (d < bestD) { bestD = d; best = st; }
    }
    return best ? Math.atan2(best.xy[1] - here[1], best.xy[0] - here[0]) : null;
  }

  /** The other direction of a single-carriageway road at the same spot. */
  private findOpposite(): Place | null { return oppositeOf(this.net!, this.place!); }

  /** The moment of the collision: stop the vehicles involved (and, if serious, everything behind). */
  private crash(): void {
    const eng = this.net!.engine, { link, s } = this.place!, n = this.def.number;
    // The next vehicle to reach the spot (so the crash is where it was placed);
    // on an empty road, after a minute, one is put there.
    if (!eng.nearestBehind(link.id, this.lane0, s, 25) && this.elapsed < 60) return;
    const first = eng.holdAt(link.id, this.lane0, s, n, 25, undefined, true);
    if (!first) return; // no room this moment: tried again next step
    this.crashed = true;
    first.v = 0;
    this.front = first.s - s;
    const add = (v: Vehicle, role: Blocker['role'], skew: number, nudge: number, opp = false) => {
      v.skew = skew; v.nudge = nudge;
      this.blockers.push({ role, opp, lane: v.lane, ds: v.s - (opp ? this.opp!.s : s), kind: v.kind, colour: v.id % 8, skew, nudge, v, found: true });
    };
    const side = this.rnd() < 0.5 ? 1 : -1;
    add(first, 'crash', side * (this.serious ? 0.45 : 0.12), side * 0.3);
    // The vehicle behind runs into it (or, if serious, one from the next lane).
    const shunt = (lane: number, at: number, skew: number, nudge: number) => {
      let v = eng.nearestBehind(link.id, lane, at, 15);
      if (v && !v.onPath && !v.look) { eng.hold(v, n); v.s = at; v.v = 0; } else v = eng.holdAt(link.id, lane, at, n, 0, undefined, true);
      if (v) { v.v = 0; add(v, 'crash', skew, nudge); }
    };
    shunt(this.lane0, first.s - first.p.length - 0.3, -side * 0.08, -side * 0.15);
    if (this.serious) {
      for (const l of this.involved.slice(1)) shunt(l, first.s - 1.5, -side * 0.6, (l > this.lane0 ? -1 : 1) * 0.6);
      for (let l = 0; l < link.lanes; l++) if (!this.involved.includes(l)) this.blockers.push(this.pending(l, false));
      if (this.opp) for (let l = 0; l < this.opp.link.lanes; l++) this.blockers.push(this.pending(l, true));
      this.findWitnesses();
    }
  }

  private pending(lane: number, opp: boolean): Blocker {
    return { role: 'witness', opp, lane, ds: 0, kind: 'car', colour: 0, skew: 0, nudge: 0, v: null, found: false };
  }

  /** Behind a serious crash the next vehicle in every free lane stops (and so blocks it). */
  private findWitnesses(): void {
    const eng = this.net!.engine;
    for (const b of this.blockers) {
      if (b.found || b.role !== 'witness') continue;
      const P = b.opp ? this.opp : this.place;
      if (!P) continue;
      const at = b.opp ? P.s : P.s + this.front - 8;
      const v = eng.nearestBehind(P.link.id, b.lane, at, 200);
      if (!v || v.onPath || v.look) continue;
      eng.hold(v, this.def.number);
      Object.assign(b, { v, found: true, kind: v.kind, colour: v.id % 8, ds: v.s - P.s });
    }
  }

  /** Put a held vehicle back after a rebuild. */
  private restore(b: Blocker): void {
    const P = b.opp ? this.opp : this.place;
    if (!P) return;
    const s = Math.min(P.link.length - 0.5, P.s + b.ds);
    const v = this.net!.engine.holdAt(P.link.id, Math.min(b.lane, P.link.lanes - 1), s, this.def.number, 0, b.kind, true);
    if (!v) return;
    v.v = 0; v.skew = b.skew; v.nudge = b.nudge;
    b.v = v;
  }

  /**
   * When each stage starts (event clock). Actual: from the crews' real
   * arrivals (Infinity while one is still on the way). Estimate: expected
   * arrivals stand in for those still on the way (for the time remaining).
   */
  private timeline(estimate: boolean): { police: number; amb: number; ambLeave: number; fire: number; through: number; recovery: number; reopen: number; end: number; aside: number; squeeze: number } {
    const now = this.elapsed, d = this.d;
    const at = (r: Responder | null) => (r ? (estimate ? r.arrival(now) : r.arrivedAt) : Infinity);
    let police = at(this.police);
    if (this.solo) {
      // The chasing patrol cars are there at once; the ambulance and fire engine come from their stations.
      for (const r of this.chasers) police = Math.min(police, at(r));
      const amb = at(this.amb), fire = at(this.fire);
      const through = Math.max(amb, fire) + d.through;
      // Collision investigation, then the recovery truck, then the lanes reopen one by one.
      const recovery = Math.max(through, d.investigate) + d.recovery;
      const reopen = recovery + d.work;
      return { police, amb, ambLeave: amb + d.stay, fire, through, recovery, reopen, end: reopen + d.lane * this.place!.link.lanes, aside: Infinity, squeeze: Infinity };
    }
    if (this.serious) {
      const amb = at(this.amb), fire = at(this.fire);
      let through = Math.max(amb, fire) + d.through;
      if (this.heli) through = Math.max(through, this.heli.leaving(estimate) + 60);
      const recovery = through + d.recovery;
      return { police, amb, ambLeave: amb + d.stay, fire, through, recovery, reopen: recovery + d.end, end: recovery + d.end, aside: Infinity, squeeze: Infinity };
    }
    const aside = this.officers ? police + d.aside : d.asideAt;
    return { police, amb: Infinity, ambLeave: Infinity, fire: Infinity, through: Infinity, recovery: Infinity, reopen: Infinity, end: aside + d.minorEnd, aside, squeeze: Math.min(aside, d.squeeze) };
  }

  private stageAt(t: number): CollisionStage {
    const T = this.timeline(false);
    if (t >= T.end) return 'done';
    if (this.serious) return t < T.police ? 'crash' : t < T.through ? 'closed' : t < T.recovery ? 'through' : t < T.reopen ? 'recovery' : 'reopen';
    return t < T.aside ? 'crash' : 'aside';
  }

  protected step(): void {
    const eng = this.net!.engine;
    const stage = this.stageAt(this.elapsed);
    if (stage === 'done') { this.finish(); return; }
    if (!this.crashed) { this.crash(); return; }
    for (const b of this.blockers) {
      if (!b.found) continue;
      if (!b.v || !eng.has(b.v)) { this.restore(b); continue; }
      const P = b.opp ? this.opp : this.place;
      if (P && !b.v.onPath && b.v.link === P.link.id) b.ds = b.v.s - P.s;
    }
    if (stage === 'crash' && this.serious) this.findWitnesses();
    // Crews leave as their work is done.
    const T = this.timeline(false);
    if (this.amb?.onScene && this.elapsed >= T.ambLeave) this.amb.leave(eng, this.heli ? 'base' : 'hospital', !this.heli);
    if (this.fire?.onScene && stage === 'recovery') this.fire.leave(eng, 'base', false);
    const squeeze = !this.serious && this.single && !this.wrecks && this.elapsed >= T.squeeze;
    // Reopening: one more lane every few minutes.
    const open = stage === 'reopen' ? Math.min(this.place!.link.lanes, 1 + Math.floor((this.elapsed - T.reopen) / Math.max(1, this.d.lane))) : 0;
    if (open !== this.reopened) { this.reopened = open; this.stage = stage; this.effects(); }
    if (stage !== this.stage || squeeze) {
      this.stage = stage;
      this.effects();
    }
  }

  /** All clear: the road reopens and the crews still there drive off. */
  private finish(): void {
    const eng = this.net!.engine;
    for (const r of this.responders) r.leave(eng, 'base', false);
    this.heli?.goNow(this.elapsed);
    this.clear();
    this.done = true;
  }

  /** Make the network match the current stage: what is held, closed and slowed. */
  private effects(): void {
    const eng = this.net!.engine, { link } = this.place!, n = this.def.number;
    const stage = this.stage, single = this.single;
    const T = this.timeline(false);
    // Crashed vehicles leave the traffic: moved aside (minor), or traffic edges round them.
    const toWrecks = (!this.serious && (stage === 'aside' || (single && this.elapsed >= T.squeeze)))
      || (this.serious && single && (stage === 'through' || stage === 'recovery'));
    if (toWrecks && !this.wrecks) {
      this.wrecks = [];
      for (const b of this.blockers) {
        if (b.role !== 'crash') continue;
        this.wrecks.push({ ds: b.ds, lat: laneOffset(link, b.lane) + b.nudge, skew: b.skew, kind: b.kind, colour: b.colour });
        if (b.v) eng.release(b.v, true);
        b.v = null; b.found = false;
      }
      this.blockers = this.blockers.filter((b) => b.role !== 'crash');
    }
    // Recovered: the wreck is gone.
    if (stage === 'reopen') {
      for (const b of this.blockers) if (b.role === 'crash' && b.v) eng.release(b.v, true);
      this.blockers = this.blockers.filter((b) => b.role !== 'crash');
      this.wrecks = null;
    }
    // Trapped traffic is let past.
    if (stage === 'through' || stage === 'recovery' || stage === 'reopen') {
      for (const b of this.blockers) if (b.role === 'witness') { if (b.v) eng.release(b.v, false, true); b.found = false; b.v = null; }
      this.blockers = this.blockers.filter((b) => b.role !== 'witness');
    }
    // Traffic starts moving again: queued drivers' waits start afresh.
    if (stage === 'aside' || stage === 'through' || (this.wrecks && !this.serious)) eng.resetWaits();
    const closed = this.serious && stage !== 'crash' && stage !== 'reopen';
    eng.closeLink(link.id, closed);
    if (this.opp) eng.closeLink(this.opp.link.id, closed);
    // Speed zones.
    eng.clearZones(n);
    eng.clearLaneClosures(n);
    const s0 = this.place!.s + this.front;
    const from = Math.max(0, s0 - 90), to = Math.min(link.length, s0 + this.rowLength() + 10);
    if (stage === 'reopen') {
      // Lanes reopen one at a time, the one the wreck was in last; slowly past the scene.
      const order = [...Array(link.lanes).keys()].sort((a, b) => Math.abs(b - this.lane0) - Math.abs(a - this.lane0));
      for (const l of order.slice(this.reopened)) eng.closeLane(link.id, l, Math.max(0, s0 - 60), to, n);
      eng.addZone(link.id, from, to, Math.min(link.speed, (single ? 20 : 30) * MPH), n);
      if (this.opp) eng.addZone(this.opp.link.id, Math.max(0, this.opp.s - 80), Math.min(this.opp.link.length, this.opp.s + 40), Math.min(this.opp.link.speed, 20 * MPH), n);
      return;
    }
    if (!this.serious) {
      if (stage === 'aside') {
        const mph = this.motorway ? 40 : single ? 20 : 25;
        eng.addZone(link.id, from, to, Math.min(link.speed, mph * MPH), n, this.motorway ? 0 : single ? -0.9 : -0.6);
      } else if (this.wrecks) {
        eng.addZone(link.id, from, to, Math.min(link.speed, 10 * MPH), n, -2.2);
      }
    } else if (stage === 'through' || stage === 'recovery') {
      eng.addZone(link.id, from, to, Math.min(link.speed, 10 * MPH), n, single ? -2.2 : 0);
      if (this.opp) eng.addZone(this.opp.link.id, Math.max(0, this.opp.s - 80), Math.min(this.opp.link.length, this.opp.s + 40), Math.min(this.opp.link.speed, 15 * MPH), n);
    }
  }

  /** Length of the line of emergency vehicles downstream of the crash. */
  private rowLength(): number {
    return this.serious ? 8 + EMERGENCY_SIZE.police.length + EMERGENCY_SIZE.ambulance.length + EMERGENCY_SIZE.fire.length + 12 : 20;
  }

  /**
   * Where a crew parks. Serious: in a row beyond the wreckage, in the
   * lane(s) it blocks. Minor: beyond the shunt in its lane, then behind the
   * vehicles on the hard shoulder or verge once they are moved there.
   */
  protected slotOf(r: Responder): Slot {
    const L = this.place!.link, w = L.laneWidth;
    // Patrol cars from the chase: behind the wreck, shielding it.
    const ci = this.chasers.indexOf(r);
    if (ci >= 0) {
      const back = this.front - lengthOf(this.blockers.find((b) => b.role === 'crash')?.kind ?? 'car') - 8 - ci * (EMERGENCY_SIZE.police.length + 4);
      return { ds: back - EMERGENCY_SIZE.police.length / 2, lat: laneOffset(L, this.lane0), skew: ci === 0 ? 0.3 : 0 };
    }
    const lat = this.involved.reduce((a, l) => a + laneOffset(L, l), 0) / Math.max(1, this.involved.length);
    let ds = this.front + 8;
    if (!this.serious && this.stage === 'aside') {
      let back = this.front;
      for (const wr of this.wrecks ?? []) back -= lengthOf(wr.kind) + 1.5;
      return { ds: back - 3, lat: laneOffset(L, 0) + w * (this.motorway ? 0.95 : this.single ? 0.55 : 0.75) };
    }
    for (const k of ['police', 'ambulance', 'fire'] as const) {
      const len = EMERGENCY_SIZE[k].length;
      if (k === r.kind) return { ds: ds + len / 2, lat, skew: k === 'fire' ? 0.25 : 0 };
      ds += len + 4;
    }
    return { ds, lat };
  }

  /** Where the air ambulance lands: on the closed carriageway beyond the crews, or in a field beside the road. */
  protected padOf(): { xy: XY; level: number } {
    const L = this.place!.link, w = L.laneWidth;
    let s = this.place!.s + this.front + this.rowLength() + 25;
    let lat = (laneOffset(L, 0) + laneOffset(L, L.lanes - 1)) / 2;
    if (s > L.length - 8) { s = Math.min(L.length, this.place!.s + this.front); lat = laneOffset(L, 0) + w * 0.5 + 40; }
    const { point, dir } = pointAt(L.line, s, L.cum);
    return { xy: add(point, scale(perp(dir), lat)), level: lat > laneOffset(L, 0) + w ? 0 : linkLevel(L, s) };
  }

  clear(): void {
    const net = this.net;
    if (net) {
      for (const b of this.blockers) if (b.v && net.engine.has(b.v)) net.engine.release(b.v, b.role === 'crash', true);
      net.engine.clearZones(this.def.number);
      net.engine.clearLaneClosures(this.def.number);
      if (this.place) net.engine.closeLink(this.place.link.id, false);
      if (this.opp) net.engine.closeLink(this.opp.link.id, false);
      net.engine.resetWaits();
    }
    this.blockers = [];
    this.wrecks = null;
  }

  phase(): string {
    const t = this.elapsed;
    const eta = (r: Responder | null) => Math.max(1, Math.round((r!.arrival(t) - t) / 60));
    if (this.solo) {
      const coming = [!this.amb!.arrived ? `ambulance (about ${eta(this.amb)} min)` : '', !this.fire!.arrived ? `fire engine (about ${eta(this.fire)} min)` : ''].filter(Boolean);
      switch (this.stage) {
        case 'crash':
        case 'closed': return `Pursuit ended in a crash: road closed${coming.length ? `, ${coming.join(' and ')} on the way` : ', emergency services on scene'}`;
        case 'through': return t < this.d.investigate ? 'Road closed: collision investigation, trapped traffic let past' : 'Road closed: collision investigation';
        case 'recovery': return 'Road closed: recovery truck removing the crashed car';
        case 'reopen': return `Road reopening: ${this.reopened} of ${this.place!.link.lanes} lane${this.place!.link.lanes === 1 ? '' : 's'} open`;
        default: return 'Pursuit crash';
      }
    }
    if (this.serious) {
      switch (this.stage) {
        case 'crash': return `Serious collision: traffic stopped, police on the way (about ${eta(this.police)} min)`;
        case 'closed': {
          const who = ['police', this.amb!.onScene ? 'ambulance' : '', this.fire!.onScene ? 'fire service' : '', this.heli?.state === 'landed' ? 'air ambulance' : ''].filter(Boolean);
          const list = who.length > 2 ? `${who.slice(0, -1).join(', ')} and ${who[who.length - 1]}` : who.join(' and ');
          const coming = [!this.amb!.arrived ? 'ambulance' : '', !this.fire!.arrived ? 'fire engine' : ''].filter(Boolean);
          return `Road closed: ${list} on scene${coming.length ? `, ${coming.join(' and ')} on the way` : ''}`;
        }
        case 'through': return 'Road closed: trapped traffic being let past the scene';
        default: return 'Road closed: vehicles being recovered, road being cleared';
      }
    }
    if (this.stage === 'aside') return `Vehicles moved to the ${this.motorway ? 'hard shoulder' : 'side of the road'}, ${t >= this.recoveryAt() ? 'recovery on scene' : 'waiting for recovery'}`;
    if (this.single) return this.wrecks ? 'Collision: traffic edging past' : 'Collision blocking the road';
    if (this.officers) return this.police!.arrived ? 'Collision: lane closed, traffic officers on scene' : `Collision blocking a lane, traffic officers on the way (about ${eta(this.police)} min)`;
    return 'Collision blocking a lane';
  }

  private recoveryAt(): number { const T = this.timeline(true); return T.aside + (T.end - T.aside) / 2; }

  remaining(): number | null { return this.timed ? Math.max(0, this.timeline(true).end - this.elapsed) : null; }

  blocked(): [number, number] | undefined {
    if (!this.place) return undefined;
    const lanes = this.place.link.lanes;
    if (this.stage === 'reopen') return [lanes - this.reopened, lanes];
    if (this.serious) return [this.stage === 'crash' || this.stage === 'closed' ? lanes : single(this) ? 0 : this.involved.length, lanes];
    return [this.stage === 'aside' || this.wrecks ? 0 : 1, lanes];
    function single(r: CollisionRun) { return r.single; }
  }

  scene(out: SceneVehicle[]): void {
    if (!this.place || this.done) return;
    const L = this.place.link, t = this.elapsed;
    let k = 0;
    const put = (s: number, lat: number, kind: DrawnKind, colour: number, skew: number, lights: 'hazard' | 'blue') => {
      if (s < 0 || s > L.length) { k++; return; }
      const { point, dir } = pointAt(L.line, s, L.cum);
      const q = add(point, scale(perp(dir), lat));
      out.push({ id: sceneId(this.def.number, k++), kind, colour, x: q[0], y: q[1], heading: Math.atan2(dir[1], dir[0]) + skew, hazard: lights === 'hazard', blue: lights === 'blue', level: linkLevel(L, s) });
    };
    const s0 = this.place.s + this.front;
    const w = L.laneWidth;
    if (!this.serious && this.stage === 'aside') {
      // On the hard shoulder / verge: the wrecks, (officers behind), recovery in front.
      const lat = laneOffset(L, 0) + w * (this.motorway ? 0.95 : this.single ? 0.55 : 0.75);
      let s = s0;
      for (const wr of this.wrecks ?? []) { put(s, lat, wr.kind, wr.colour, wr.skew * 0.3, 'hazard'); s -= lengthOf(wr.kind) + 1.5; }
      const rk: VehicleKind = (this.wrecks ?? []).some((x) => x.kind === 'lorry' || x.kind === 'bus') ? 'lorry' : 'van';
      k = 4;
      if (t >= this.recoveryAt()) put(s0 + 2 + lengthOf(rk), lat, rk, 0, 0, 'hazard');
      return;
    }
    // Wrecks still where they crashed (traffic edges round them).
    if (this.wrecks) for (const wr of this.wrecks) put(this.place.s + wr.ds, wr.lat, wr.kind, wr.colour, wr.skew, 'hazard');
    // A pursuit crash: the recovery truck pulls up in front of the wreck.
    if (this.solo) {
      const b = this.blockers.find((x) => x.role === 'crash');
      if (this.stage === 'recovery' && b) {
        k = 4;
        const rk: VehicleKind = b.kind === 'car' || b.kind === 'van' ? 'van' : 'lorry';
        put(this.place.s + b.ds + lengthOf(rk) / 2 + 3, laneOffset(L, b.lane) + b.nudge * 0.5, rk, 0, 0, 'hazard');
      }
      return;
    }
    // The recovery truck takes the fire engine's place in the row.
    if (this.serious && this.stage === 'recovery') {
      k = 4;
      const f = this.slotOf(this.fire!);
      put(this.place.s + f.ds, f.lat, 'lorry', 0, 0, 'hazard');
    }
  }
}

