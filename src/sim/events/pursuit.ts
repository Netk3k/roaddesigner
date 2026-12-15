/**
 * Police pursuits.
 *
 * A patrol car tries to stop a car near the event's point; the driver flees
 * (see the engine's `flee`): fast, weaving through the gaps in traffic,
 * undertaking, overtaking into the oncoming lane of single carriageways,
 * pushing through junctions, but never into a gap that isn't there. Patrol
 * cars chase it on blue lights (traffic ahead makes way), a second one
 * joins, and a police helicopter may come and track it from above.
 *
 * It ends one of three ways:
 * - a crash: each risky manoeuvre carries a chance of the driver losing
 *   control. The car slides into the barrier or central reserve and the
 *   carriageway is closed; the patrol cars stop behind it, an ambulance, fire
 *   engine and more police come through the queue, the collision is
 *   investigated, the wreck recovered and the lanes reopen one at a time
 *   (run as a CollisionRun in its pursuit mode);
 * - caught: a stinger lets the tyres down (or the car is boxed in by
 *   traffic): it stops, the driver is arrested, and the car waits for
 *   recovery while traffic passes in the other lanes;
 * - an escape: the driver gets away (out of the area, or the pursuit is
 *   called off) and the patrol cars give up.
 */
import type { Vehicle } from '../engine/engine';
import { EMERGENCY_SIZE, LIVERY, type DrawnKind, type VehicleKind } from '../engine/vehicleTypes';
import { laneOffset, linkLevel } from '../network/build';
import { add, perp, pointAt, scale, type XY } from '../../core/geometry/polyline';
import type { LngLat } from '../../core/types';
import type { PursuitOptions, TrafficEventDef, TrafficEventStatus } from './types';
import { CollisionRun } from './collision';
import {
  EventRun, lengthOf, MPH, placeOn, Responder, RESPONDER_IDS, roadsNear, sceneId, STATION_SNAP,
  type Network, type SceneVehicle, type Slot,
} from './crew';

/** Chance of losing control on each risky manoeuvre. */
const RISK: Record<PursuitOptions['risk'], number> = { never: 0, low: 0.02, medium: 0.05, high: 0.1 };
const DEFAULTS: PursuitOptions = { risk: 'medium', ending: 'any', air: 'maybe' };

/** Police helicopter: top speed (m/s), circling radius over the suspect (m), distance it appears from (m). */
const HELI_TOP = 75;
const HELI_ORBIT = 180;
const HELI_FROM = 3500;

/**
 * A police helicopter: flies in, then circles above whatever it tracks (the
 * fleeing car, then the scene where the chase ended) and flies away when
 * told. Drawn only.
 */
class TrackingHeli {
  state: 'called' | 'inbound' | 'over' | 'leaving' | 'gone' = 'called';
  private x = 0;
  private y = 0;
  private h = 0;
  private theta = 0;
  private ll: LngLat | null = null;
  private goneAt = Infinity;

  constructor(readonly joinAt: number, private readonly bearing: number) {}

  get flying(): boolean { return this.state === 'inbound' || this.state === 'over' || this.state === 'leaving'; }

  /** A new network: same place on the ground. */
  attach(net: Network): void {
    if (this.ll) [this.x, this.y] = net.toLocal(this.ll);
  }

  update(net: Network, now: number, dt: number, target: XY | null): void {
    if (this.state === 'called') {
      if (now < this.joinAt || !target) return;
      this.x = target[0] + Math.cos(this.bearing) * HELI_FROM;
      this.y = target[1] + Math.sin(this.bearing) * HELI_FROM;
      this.theta = this.bearing;
      this.state = 'inbound';
    }
    if (this.state === 'gone') return;
    let dx: number, dy: number, top = HELI_TOP;
    if (this.state === 'leaving' || !target) {
      if (now >= this.goneAt) { this.state = 'gone'; return; }
      dx = Math.cos(this.h); dy = Math.sin(this.h); top = 60;
    } else {
      // Circle the target (straight at it while still coming in).
      this.theta += (dt * 30) / HELI_ORBIT;
      const wx = target[0] + Math.cos(this.theta) * HELI_ORBIT, wy = target[1] + Math.sin(this.theta) * HELI_ORBIT;
      dx = wx - this.x; dy = wy - this.y;
      const d = Math.hypot(dx, dy);
      if (this.state === 'inbound' && d < HELI_ORBIT) this.state = 'over';
      top = Math.min(HELI_TOP, Math.max(20, d / 2));
    }
    const d = Math.hypot(dx, dy) || 1;
    const step = Math.min(top * dt, this.state === 'leaving' ? Infinity : Math.hypot(dx, dy));
    this.x += (dx / d) * step; this.y += (dy / d) * step;
    if (step > 0.05) {
      const want = Math.atan2(dy, dx);
      let dh = want - this.h;
      while (dh > Math.PI) dh -= 2 * Math.PI;
      while (dh < -Math.PI) dh += 2 * Math.PI;
      this.h += Math.sign(dh) * Math.min(Math.abs(dh), 1.2 * dt);
    }
    if (net.toLngLat) this.ll = net.toLngLat([this.x, this.y]);
  }

  /** Off home (soon after the chase ends). */
  leave(now: number): void {
    if (this.state === 'called') this.state = 'gone';
    else if (this.state === 'inbound' || this.state === 'over') { this.state = 'leaving'; this.goneAt = now + 60; }
  }

  draw(number: number, out: SceneVehicle[]): void {
    if (!this.flying) return;
    out.push({ id: sceneId(number, RESPONDER_IDS + 50), kind: 'helicopter', colour: LIVERY.police * 8 + 6, x: this.x, y: this.y, heading: this.h, hazard: false, blue: false, level: 1 });
  }
}

type Stage =
  /** Waiting for a car to come along to be stopped. */
  | 'start'
  | 'chase'
  /** A stinger has let the tyres down: slowing to a stop. */
  | 'stinger'
  /** The police are losing it (it is heading out of the area). */
  | 'escaping'
  /** Lost control: sliding into the barrier. */
  | 'crashing'
  /** Crashed: the collision (see `after`) runs the scene. */
  | 'crashed'
  /** Stopped and arrested. */
  | 'caught'
  /** Got away: the patrol cars drive off. */
  | 'escaped';

interface Chaser { v: Vehicle | null; last: LngLat | null }

export class PursuitRun extends EventRun {
  private o: PursuitOptions;
  private stage: Stage = 'start';
  private timed = false;
  /** Durations (s): the chase, until backup joins, the arrest, until recovery, … */
  private d = { chase: 0, backup: 0, arrest: 0, recovery: 0, clear: 0, hover: 0 };
  private suspect: Vehicle | null = null;
  private suspectId = -1;
  /** Risky manoeuvres already rolled for. */
  private seen = 0;
  private startAt = 0;
  private crashDue = false;
  /** When the crash fell due (a suspect stuck in traffic crashes at any speed after a while). */
  private crashDueAt = -1;
  private chasers: Chaser[] = [];
  private followIn = 0;
  private backupAt = Infinity;
  private heli: TrackingHeli | null = null;
  /** Where the suspect is now (or where it all ended). */
  private here: LngLat | null = null;
  /** The crash, once it has happened. */
  private after: CollisionRun | null = null;
  private crashAt = 0;
  private slide = { nudge: 0, skew: 0 };
  private outcome: 'crash' | 'caught' | 'escape' | null = null;
  private endedAt = Infinity;
  /** Caught: the patrol cars on scene, the car (off the traffic) and where it waits. */
  private crew: Responder[] = [];
  private prop: { ds: number; lat: number; to: number; lane: number; kind: VehicleKind; colour: number } | null = null;
  private where: 'shoulder' | 'verge' | 'lane' = 'lane';
  private custody = false;
  /** When the first patrol car pulled up at the stopped car (Infinity: not yet); the arrest runs from then. */
  private arrestAt = Infinity;
  /** The chase has run its time and it is to end with a stinger, once a patrol car is close behind. */
  private stingerDue = false;

  constructor(def: TrafficEventDef) {
    super(def);
    this.o = { ...DEFAULTS, ...def.pursuit };
  }

  get responders(): Responder[] { return this.crew; }

  get lingering(): boolean {
    const eng = this.net?.engine;
    return super.lingering || this.chasers.some((c) => !!c.v && !!eng?.has(c.v)) || !!this.heli?.flying || !!this.after?.lingering;
  }

  // ---- placing ----

  attach(net: Network): void {
    if (this.stage === 'start') { super.attach(net); return; }
    this.net = net;
    this.timesCache = null;
    this.heli?.attach(net);
    if (this.after) { this.after.attach(net); this.place = this.after.place; this.state = this.after.state; return; }
    if (this.done) { this.abandon(); return; }
    const eng = net.engine;
    // (Where the chase is now: the suspect itself, carried over with the traffic, or where it was last seen.)
    const carried = this.suspectId >= 0 ? eng.byId(this.suspectId) : null;
    const at = carried ? (() => { const p = eng.pose(carried); return [p.x, p.y] as XY; })() : this.here ? net.toLocal(this.here) : null;
    const [x0, y0, x1, y1] = net.bounds;
    const inside = !!at && at[0] >= x0 && at[0] <= x1 && at[1] >= y0 && at[1] <= y1;
    const P = inside ? placeOn(eng.graph.links, at!) : null;
    this.state = this.def.paused ? 'paused' : 'active';
    switch (this.stage) {
      case 'chase':
      case 'stinger':
      case 'escaping': {
        // The suspect came across with the traffic (same id); the patrol cars are put back where they were.
        if (!P) { this.getAway(); return; }
        this.place = P;
        let S = eng.byId(this.suspectId);
        if (!S) {
          S = eng.holdAt(P.link.id, P.lane, P.s, this.def.number, 0, 'car', true);
          if (S) eng.release(S, false);
        }
        if (!S) { this.getAway(); return; }
        const cap = this.stage === 'stinger' ? Math.max(1, this.suspect?.cap ?? 5) : Infinity;
        this.suspect = S; this.suspectId = S.id;
        eng.setFlee(S, true);
        S.cap = cap;
        this.seen = 0;
        eng.extendRoute(S);
        for (const c of this.chasers) {
          c.v = null;
          const q = c.last ? placeOn(eng.graph.links, net.toLocal(c.last)) : null;
          if (q) this.addChaser({ link: q.link.id, s: q.s }, c);
        }
        return;
      }
      case 'crashing':
        // The car went with the old network mid-slide: it has stopped where it was.
        if (!P || !this.suspect) { this.getAway(); return; }
        this.place = P;
        this.toAftermath();
        return;
      case 'caught': {
        if (!P) { this.place = null; this.state = 'outside'; return; }
        this.place = P;
        const c = this.callout();
        for (const r of this.crew) r.reattach(c, this.slotOf(r));
        this.effects();
        return;
      }
      case 'escaped':
        for (const c of this.chasers) c.v = null;
        return;
    }
  }

  protected apply(): void {
    if (this.timed) return;
    this.timed = true;
    const m = (lo: number, hi: number) => this.minutes(lo, hi);
    this.d.chase = m(2.5, 5);
    this.d.backup = m(0.5, 1.5);
    this.d.arrest = m(10, 20);
    this.d.recovery = m(20, 30);
    this.d.clear = m(4, 8);
    this.d.hover = m(4, 8);
    if (this.o.air === 'yes' || (this.o.air === 'maybe' && this.rnd() < 0.5)) {
      this.heli = new TrackingHeli(this.o.air === 'yes' ? m(1, 2) : m(1.5, 3), this.rnd() * 2 * Math.PI);
    }
  }

  // ---- running ----

  update(dt: number): void {
    if (!this.net) return;
    if (this.after) {
      // Crashed: the collision runs the scene; the helicopter circles above it for a while.
      this.after.def.paused = this.def.paused;
      this.after.update(dt);
      this.elapsed = this.crashAt + this.after.elapsed;
      this.state = this.after.state;
      this.tickHeli(dt, this.after.place ? this.placeXY(this.after.place.link, this.after.place.s, 0) : null);
      if (this.after.done && !this.after.lingering && !this.heli?.flying) this.done = true;
      return;
    }
    // The chase goes on while the event is paused (only its clock stops).
    this.keepUp(dt);
    if (this.stage === 'escaped') {
      // Over: the patrol cars drive off (and the helicopter flies away).
      this.elapsed += dt;
      this.driveOff();
      return;
    }
    super.update(dt);
  }

  /** Every update: where everyone is, patrol cars kept on the suspect's tail, the helicopter. */
  private keepUp(dt: number): void {
    const net = this.net!, eng = net.engine, S = this.suspect;
    const chasing = this.stage === 'chase' || this.stage === 'stinger' || this.stage === 'escaping';
    let target: XY | null = null;
    if (S && eng.has(S)) {
      const p = eng.pose(S);
      target = [p.x, p.y];
      if (net.toLngLat) this.here = net.toLngLat(target);
      if (!S.onPath && chasing) this.place = { link: eng.graph.links[S.link], s: S.s, lane: S.lane };
    } else if (this.place && this.stage !== 'start') {
      target = this.prop ? this.placeXY(this.place.link, this.place.s + this.prop.ds, this.prop.lat) : this.placeXY(this.place.link, this.place.s, 0);
    }
    for (const c of this.chasers) {
      if (c.v && !eng.has(c.v)) c.v = null;
      if (c.v && net.toLngLat) { const p = eng.pose(c.v); c.last = net.toLngLat([p.x, p.y]); }
    }
    this.followIn -= dt;
    if (chasing && S && eng.has(S) && this.followIn <= 0) {
      this.followIn = 0.5;
      for (const c of this.chasers) if (c.v?.chase) eng.follow(c.v, S);
    }
    this.tickHeli(dt, target);
  }

  private tickHeli(dt: number, target: XY | null): void {
    if (!this.heli || !this.net) return;
    // Not called in once the chase is over.
    if (this.heli.state === 'called' && this.outcome) { this.heli.leave(this.elapsed); return; }
    if (this.outcome && this.elapsed >= this.endedAt + (this.outcome === 'escape' ? 20 : this.d.hover)) this.heli.leave(this.elapsed);
    this.heli.update(this.net, this.elapsed, dt, target);
  }

  protected step(dt: number): void {
    switch (this.stage) {
      case 'start': this.begin(); break;
      case 'chase':
      case 'stinger':
      case 'escaping': this.chase(dt); break;
      case 'crashing': this.sliding(dt); break;
      case 'caught': this.arrest(dt); break;
      default: break;
    }
  }

  /** A patrol car tries to stop the next car along; it takes off. (On an empty road, after a few seconds, one is there.) */
  private begin(): void {
    const eng = this.net!.engine, P = this.place!;
    let best: Vehicle | null = null;
    for (let l = 0; l < P.link.lanes; l++) {
      const v = eng.nearestBehind(P.link.id, l, P.s, Math.min(P.s, 300));
      if (v && v.kind === 'car' && !v.look && !v.onPath && v.s > 35 && (!best || v.s > best.s)) best = v;
    }
    if (!best && this.elapsed > 15) {
      const s = Math.min(P.link.length - 1, Math.max(40, P.s));
      const v = eng.holdAt(P.link.id, P.lane, s, this.def.number, 0, 'car', true);
      if (v) { eng.release(v, false); v.v = Math.min(P.link.speed * 0.8, 20); best = v; }
    }
    if (!best) return;
    this.suspect = best;
    this.suspectId = best.id;
    eng.setFlee(best, true);
    eng.extendRoute(best);
    this.seen = 0;
    this.startAt = this.elapsed;
    this.backupAt = this.startAt + this.d.backup;
    this.stage = 'chase';
    // Where the chase is (kept up every update; known now, should the network be rebuilt first).
    if (this.net!.toLngLat) { const p = eng.pose(best); this.here = this.net!.toLngLat([p.x, p.y]); }
    this.addChaser({ link: best.link, s: Math.max(5, best.s - 30) });
  }

  /** A patrol car on blue lights, set on the suspect's tail. */
  private addChaser(from: { link: number; s: number }, reuse?: Chaser): boolean {
    const eng = this.net!.engine, S = this.suspect;
    if (!S || !eng.has(S)) return false;
    const v = eng.dispatch('police', from, null, true);
    if (!v) return false;
    eng.setChase(v, true);
    eng.follow(v, S);
    if (reuse) reuse.v = v;
    else this.chasers.push({ v, last: null });
    return true;
  }

  /** Backup: from the nearest police station, or in from the edge of the area. */
  private sendBackup(): void {
    const net = this.net!, eng = net.engine, S = this.suspect!, links = eng.graph.links;
    const p = eng.pose(S);
    let from: { link: number; s: number } | null = null;
    let bestD = 2500;
    for (const st of net.stations ?? []) {
      if (st.kind !== 'police') continue;
      const d = Math.hypot(st.xy[0] - p.x, st.xy[1] - p.y);
      if (d < bestD && d > 300) { const r = roadsNear(links, st.xy, STATION_SNAP)[0]; if (r) { bestD = d; from = { link: r.link, s: r.s }; } }
    }
    if (!from) {
      // The road into the area nearest the chase (not right on top of it).
      let bd = Infinity;
      for (const e of eng.entryLinks) {
        const q = links[e].line[0], d = Math.hypot(q[0] - p.x, q[1] - p.y);
        if (d > 400 && d < bd) { bd = d; from = { link: e, s: 2 }; }
      }
    }
    if (from) this.addChaser(from);
  }

  private chase(dt: number): void {
    const eng = this.net!.engine, t = this.elapsed, S = this.suspect;
    // Gone: it drove out of the area.
    if (!S || !eng.has(S)) { this.getAway(); return; }
    const plan = this.o.ending;
    if (this.stage !== 'escaping') eng.extendRoute(S);
    // Backup joins (or replaces patrol cars that lost it).
    const active = this.chasers.filter((c) => c.v).length;
    if (t >= this.backupAt && active < 2) { this.sendBackup(); this.backupAt = t + 30; }
    // Each risky manoeuvre: a chance of losing control.
    const p = plan === 'crash' && t >= this.startAt + this.d.chase ? 1 : plan === 'any' || plan === 'crash' ? RISK[this.o.risk] : 0;
    while (this.seen < S.risky) { this.seen++; if (this.rnd() < p) this.crashDue = true; }
    // Made to crash at the end of the chase: on the next risky manoeuvre, or soon anyway.
    if (plan === 'crash' && t >= this.startAt + this.d.chase + 30) this.crashDue = true;
    if (this.crashDue && this.crashDueAt < 0) this.crashDueAt = t;
    if (this.crashDue && this.stage === 'chase' && this.canSlide(S, t - this.crashDueAt > 45)) { this.loseControl(); return; }
    // Boxed in by traffic with a patrol car right behind: arrested there.
    if (this.stage === 'chase' && (plan === 'any' || plan === 'caught') && S.v < 1 && S.wait > 5 && !S.onPath && this.chaserBehind(S, 40)) { this.caught(); return; }
    if (this.stage === 'stinger') {
      // The tyres go down; it limps on clear of a junction before it stops (unless traffic boxes it in with police behind).
      const L = eng.graph.links[S.link];
      const atJunction = S.onPath || L.length - S.s < 30 || S.s < S.p.length + 8;
      S.cap = Math.max(atJunction ? 2.5 : 0, S.cap - 1.2 * dt);
      if (S.v < 0.6 && ((S.cap < 1.5 && !atJunction) || (S.wait > 8 && !S.onPath && this.chaserBehind(S, 40)))) this.caught();
      return;
    }
    // Time's up: how it ends (if not by a crash).
    if (this.stage === 'chase' && !this.stingerDue && t >= this.startAt + this.d.chase && plan !== 'crash') {
      const end = plan === 'any' ? (this.rnd() < (this.heli?.flying ? 0.25 : 0.45) ? 'escape' : 'caught') : plan;
      if (end === 'caught') this.stingerDue = true;
      else { this.stage = 'escaping'; this.endedAt = t + this.minutes(1, 1.5); }
    }
    // A stinger is laid in its path once a patrol car is right behind it (left to chance: lost if none catches up in 3 min).
    if (this.stage === 'chase' && this.stingerDue) {
      if (this.chaserBehind(S, 150)) { this.stage = 'stinger'; S.cap = Math.max(S.v, 5); }
      else if (plan === 'any' && t >= this.startAt + this.d.chase + 180) { this.stingerDue = false; this.stage = 'escaping'; this.endedAt = t + this.minutes(1, 1.5); }
    }
    // Still not out of the area a minute or so later: the pursuit is called off.
    if (this.stage === 'escaping' && t >= this.endedAt) this.getAway();
  }

  /** A patrol car right behind the suspect (within d m, going the same way: not one on a road alongside or across). */
  private chaserBehind(S: Vehicle, d: number): boolean {
    const eng = this.net!.engine, p = eng.pose(S), cx = Math.cos(p.heading), cy = Math.sin(p.heading);
    return this.chasers.some((c) => {
      if (!c.v || !eng.has(c.v)) return false;
      const q = eng.pose(c.v), dx = p.x - q.x, dy = p.y - q.y;
      return Math.hypot(dx, dy) < d && dx * cx + dy * cy > 0 && Math.cos(q.heading - p.heading) > 0.6;
    });
  }

  /**
   * Room to slide to a stop on this stretch of road (not on a junction, not
   * mid-overtake). `anySpeed`: boxed in by traffic for a while, it swerves
   * into the barrier trying to force its way past, however slowly it is going.
   */
  private canSlide(S: Vehicle, anySpeed = false): boolean {
    if (S.onPath || S.out || (S.v < 8 && !anySpeed)) return false;
    const L = this.net!.engine.graph.links[S.link];
    return L.length - S.s > (anySpeed ? 15 : 40) + (S.v * S.v) / 13;
  }

  /** Lost control: it slides across into the barrier (or the central reserve) and stops. */
  private loseControl(): void {
    const eng = this.net!.engine, S = this.suspect!, L = eng.graph.links[S.link], w = L.laneWidth;
    S.flee = false;
    S.p = { ...S.p, brake: 6.5 };
    eng.hold(S, this.def.number);
    // Into the central reserve on a dual carriageway or motorway (sometimes), else the nearside barrier / verge.
    const reserve = L.spec.dual || (L.spec.oneway !== 0 && L.lanes >= 2 && !L.spec.ramp);
    const side = reserve && this.rnd() < 0.5 ? -1 : 1;
    const edge = side > 0 ? laneOffset(L, 0) + w * 0.55 : laneOffset(L, L.lanes - 1) - w * 0.55;
    this.slide = { nudge: edge - laneOffset(L, S.lane), skew: side * (0.5 + this.rnd() * 0.6) };
    S.nudge = S.shift;
    S.skew = 0;
    this.stage = 'crashing';
    this.outcome = 'crash';
    this.endedAt = this.elapsed;
    for (const c of this.chasers) if (c.v) eng.setChase(c.v, false);
  }

  private sliding(dt: number): void {
    const eng = this.net!.engine, S = this.suspect;
    if (!S || !eng.has(S)) { this.toAftermath(); return; }
    S.nudge += Math.sign(this.slide.nudge - S.nudge) * Math.min(Math.abs(this.slide.nudge - S.nudge), 2.5 * dt);
    S.skew += Math.sign(this.slide.skew - S.skew) * Math.min(Math.abs(this.slide.skew - S.skew), 0.9 * dt);
    if (S.v < 0.05 && Math.abs(S.nudge - this.slide.nudge) < 0.05) this.toAftermath();
  }

  /** Stopped: the crash scene takes over (road closed, crews called). */
  private toAftermath(): void {
    const net = this.net!, eng = net.engine, S = this.suspect!;
    let at: LngLat | null = this.here;
    if (eng.has(S) && !S.onPath) {
      const L = eng.graph.links[S.link];
      const q = this.placeXY(L, S.s, laneOffset(L, S.lane));
      if (net.toLngLat) at = net.toLngLat(q);
    } else {
      S.nudge = this.slide.nudge; S.skew = this.slide.skew;
    }
    if (!at) { this.getAway(); return; }
    this.here = at;
    const def: TrafficEventDef = { ...this.def, type: 'collision', at, collision: { severity: 'serious', air: 'no' }, pursuit: undefined };
    const police = this.chasers.map((c) => c.v).filter((v): v is Vehicle => !!v && eng.has(v));
    this.after = new CollisionRun(def, { wreck: S, police });
    this.chasers = [];
    this.crashAt = this.elapsed;
    this.stage = 'crashed';
    this.suspect = null;
    this.after.attach(net);
    this.place = this.after.place;
  }

  // ---- caught ----

  private get sideLat(): number {
    const L = this.place!.link, w = L.laneWidth;
    return this.where === 'shoulder' ? laneOffset(L, 0) + w * 0.95 : this.where === 'verge' ? laneOffset(L, 0) + w * 0.55 : laneOffset(L, this.prop?.lane ?? 0);
  }

  /** Stopped (stinger or boxed in): the driver is arrested; the car is off the traffic, waiting for recovery. */
  private caught(): void {
    const net = this.net!, eng = net.engine, S = this.suspect!, L = eng.graph.links[S.link];
    this.place = { link: L, s: S.s, lane: S.lane };
    const motorway = L.spec.roadClass === 'motorway' && !L.spec.ramp;
    this.where = L.lanes === 1 ? 'verge' : motorway && S.lane === 0 ? 'shoulder' : 'lane';
    const len = lengthOf(S.kind);
    this.prop = { ds: -len / 2, lat: laneOffset(L, S.lane) + S.shift, to: 0, lane: S.lane, kind: S.kind, colour: S.id % 8 };
    this.prop.to = this.sideLat;
    eng.setFlee(S, false);
    eng.take(S);
    this.suspect = null;
    this.stage = 'caught';
    this.outcome = 'caught';
    this.endedAt = this.elapsed;
    // The patrol cars pull up behind it.
    const c = this.callout();
    const cars = this.chasers.map((x) => x.v).filter((v): v is Vehicle => !!v && eng.has(v));
    this.chasers = [];
    this.crew = cars.map((_, i) => new Responder('police', i));
    cars.forEach((v, i) => this.crew[i].adopt(c, v, this.slotOf(this.crew[i]), this.elapsed));
    // (None left: one comes to the scene.)
    if (!this.crew.length) { const r = new Responder('police', 0); this.crew.push(r); r.plan(c, this.elapsed, true); }
    this.effects();
  }

  /** Patrol cars in a row behind the car (in front of it on a short stretch with no room behind). */
  protected slotOf(r: Responder): Slot {
    const P = this.place!, i = Math.max(0, this.crew.indexOf(r)), len = EMERGENCY_SIZE.police.length;
    const half = this.prop ? lengthOf(this.prop.kind) / 2 : 2.2;
    const centre = this.prop?.ds ?? 0;
    const behind = P.s + centre - half - 3 - (i + 1) * (len + 3) > 0;
    const ds = behind ? centre - half - 3 - len / 2 - i * (len + 3) : centre + half + 3 + len / 2 + i * (len + 3);
    return { ds, lat: this.prop?.to ?? laneOffset(P.link, P.lane) };
  }

  private arrest(dt: number): void {
    const eng = this.net!.engine, t = this.elapsed, P = this.prop;
    if (P) P.lat += Math.sign(P.to - P.lat) * Math.min(Math.abs(P.to - P.lat), 0.9 * dt);
    // The arrest starts when the first patrol car has pulled up (or would have, from beyond the area).
    if (this.arrestAt === Infinity && (this.crew.some((r) => r.onScene) || t >= this.endedAt + 480)) this.arrestAt = t;
    const t0 = this.arrestAt;
    // The driver is taken away in the first patrol car; the other waits with the car for recovery.
    if (!this.custody && t >= t0 + this.d.arrest) {
      this.custody = true;
      if (this.crew.length > 1) this.crew[0].leave(eng, 'base', false);
    }
    if (t >= t0 + this.d.recovery + this.d.clear) {
      for (const r of this.crew) r.leave(eng, 'base', false);
      this.clear();
      this.done = true;
      return;
    }
    const key = this.effectsKey();
    if (key !== this.lastKey) this.effects();
  }

  private lastKey = '';
  private effectsKey(): string { return [this.stage, this.crew.map((r) => r.onScene).join(), this.custody].join(); }

  /** Caught: the lane closed (or slow past the hard shoulder / verge) round the car and the patrol cars. */
  private effects(): void {
    this.lastKey = this.effectsKey();
    const eng = this.net!.engine, L = this.place!.link, n = this.def.number;
    eng.clearZones(n);
    eng.clearLaneClosures(n);
    if (this.stage !== 'caught' || !this.prop) return;
    const s0 = this.place!.s;
    const slots = [...this.crew.map((r) => this.slotOf(r).ds), this.prop.ds];
    const back = s0 + Math.min(...slots) - 30, front = s0 + Math.max(...slots) + 12;
    const from = Math.max(0, back - 60), to = Math.min(L.length, front);
    if (this.where === 'lane') {
      eng.closeLane(L.id, this.prop.lane, Math.max(0, back - 20), to, n);
      eng.addZone(L.id, from, to, Math.min(L.speed, 30 * MPH), n);
    } else if (this.where === 'shoulder') {
      eng.addZone(L.id, from, to, Math.min(L.speed, 50 * MPH), n);
    } else {
      eng.addZone(L.id, from, to, Math.min(L.speed, 20 * MPH), n, -0.9);
    }
  }

  // ---- escaped ----

  /** Got away (out of the area, or the pursuit called off): the patrol cars switch off and drive on. */
  private getAway(): void {
    const eng = this.net?.engine;
    this.outcome = 'escape';
    this.stage = 'escaped';
    this.endedAt = this.elapsed;
    const S = this.suspect;
    if (eng && S && eng.has(S)) eng.setFlee(S, false);
    this.suspect = null;
    for (const c of this.chasers) if (c.v && eng?.has(c.v)) { eng.setChase(c.v, false); eng.setSiren(c.v, false); }
  }

  private driveOff(): void {
    const eng = this.net?.engine;
    if (!eng) return;
    const left = this.chasers.filter((c) => c.v && eng.has(c.v));
    // (Taken off the road if they haven't left the area a few minutes later.)
    if (this.elapsed > this.endedAt + 240) for (const c of left) { eng.take(c.v!); c.v = null; }
    if (!this.done && (!left.length || this.elapsed > this.endedAt + 240)) this.done = true;
  }

  // ---- the rest ----

  /** The event was removed: everyone off the road at once, the suspect just another car. */
  abandon(): void {
    super.abandon();
    const eng = this.net?.engine;
    for (const c of this.chasers) if (c.v && eng?.has(c.v)) eng.take(c.v);
    this.chasers = [];
    const S = this.suspect;
    if (eng && S && eng.has(S)) {
      if (S.held) eng.release(S, true);
      else eng.setFlee(S, false);
    }
    this.suspect = null;
    this.after?.abandon();
    this.heli?.leave(Infinity);
    if (this.heli) this.heli.state = 'gone';
  }

  clear(): void {
    const net = this.net;
    this.after?.clear();
    if (net) {
      net.engine.clearZones(this.def.number);
      net.engine.clearLaneClosures(this.def.number);
      const S = this.suspect;
      if (S && net.engine.has(S) && S.held) net.engine.release(S, true);
      net.engine.resetWaits();
    }
    this.prop = null;
  }

  status(): TrafficEventStatus {
    if (this.after) {
      const st = this.after.status();
      return { ...st, id: this.def.id, elapsed: this.elapsed, at: this.after.def.at, phase: this.done ? 'Cleared' : st.phase };
    }
    return { ...super.status(), at: this.here ?? undefined };
  }

  phase(): string {
    const t = this.elapsed;
    const S = this.suspect, eng = this.net?.engine;
    const cars = this.chasers.filter((c) => c.v && eng?.has(c.v)).length;
    const air = this.heli?.state === 'over' ? ', police helicopter overhead' : this.heli?.state === 'inbound' ? ', police helicopter on its way' : '';
    switch (this.stage) {
      case 'start': return 'Police trying to stop a vehicle';
      case 'chase': {
        const mph = S ? Math.round(S.v / MPH) : 0;
        return `Pursuit: suspect fleeing at ${mph} mph, ${cars || 'no'} patrol car${cars === 1 ? '' : 's'} chasing${air}`;
      }
      case 'stinger': return `Pursuit: stinger deployed, the suspect's tyres are going${air}`;
      case 'escaping': return `Pursuit: police losing sight of the suspect${air}`;
      case 'crashing': return 'Suspect lost control and crashed';
      case 'caught': {
        const t0 = this.arrestAt;
        const stopped = this.where === 'shoulder' ? 'on the hard shoulder' : this.where === 'verge' ? 'by the road' : 'in the road, lane closed';
        if (t0 === Infinity) return `Suspect stopped ${stopped}: police closing in${air}`;
        if (!this.custody) return `Suspect stopped and arrested ${this.where === 'shoulder' ? 'on the hard shoulder' : this.where === 'verge' ? 'by the road' : 'in the road, lane closed'}${air}`;
        return t >= t0 + this.d.recovery ? "Recovery truck removing the suspect's car" : "Suspect in custody: the car waits for recovery";
      }
      case 'escaped': return 'Suspect got away: pursuit called off';
      default: return 'Pursuit over';
    }
  }

  remaining(): number | null {
    if (this.stage === 'caught') return this.arrestAt === Infinity ? null : Math.max(0, this.arrestAt + this.d.recovery + this.d.clear - this.elapsed);
    if (this.stage === 'escaped') return 0;
    return null;
  }

  blocked(): [number, number] | undefined {
    if (this.stage !== 'caught' || !this.place) return undefined;
    return [this.where === 'lane' ? 1 : 0, this.place.link.lanes];
  }

  scene(out: SceneVehicle[]): void {
    if (this.after) { this.after.scene(out); this.after.drawCrew(out); }
    if (!this.done) this.heli?.draw(this.def.number, out);
    if (this.stage !== 'caught' || !this.prop || !this.place || this.done) return;
    const L = this.place.link, P = this.prop;
    const at = (ds: number, lat: number, kind: DrawnKind, colour: number, k: number) => {
      const s = Math.min(L.length, Math.max(0, this.place!.s + ds));
      const { point, dir } = pointAt(L.line, s, L.cum);
      const q = add(point, scale(perp(dir), lat));
      out.push({ id: sceneId(this.def.number, k), kind, colour, x: q[0], y: q[1], heading: Math.atan2(dir[1], dir[0]), hazard: true, level: linkLevel(L, s) });
    };
    at(P.ds, P.lat, P.kind, P.colour, 0);
    if (this.elapsed >= this.arrestAt + this.d.recovery) {
      const rk: VehicleKind = P.kind === 'car' || P.kind === 'van' ? 'van' : 'lorry';
      at(P.ds + (lengthOf(P.kind) + lengthOf(rk)) / 2 + 2, P.to, rk, 0, 1);
    }
  }

  private placeXY(L: { line: XY[]; cum: number[]; length: number }, s: number, lat: number): XY {
    const { point, dir } = pointAt(L.line, Math.min(L.length, Math.max(0, s)), L.cum);
    return add(point, scale(perp(dir), lat));
  }
}
