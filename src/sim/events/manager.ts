/**
 * Runs traffic events inside the traffic worker.
 *
 * Events are anchored to a map position, not to the road graph: link ids
 * change every time the network is rebuilt (an edit, a pan), so after each
 * build the manager finds the carriageway and lane under every event again
 * and puts its effects back (held vehicles, speed zones). Each event keeps its
 * own clock in simulated seconds, which stops while the event is paused,
 * while traffic is paused and while its place is outside the simulated area.
 *
 * Events change traffic only through the engine's event hooks (held
 * vehicles, speed zones) and add "scene" vehicles of their own (a car on the
 * hard shoulder, a recovery truck) that are drawn but are not traffic.
 */
import { ScenarioRun } from './scenario';
import type { Vehicle } from '../engine/engine';
import { EMERGENCY_SIZE, VEHICLE_PARAMS, type DrawnKind, type EmergencyKind, type VehicleKind } from '../engine/vehicleTypes';
import { laneOffset, linkLevel } from '../network/build';
import { add, nearestOnLine, perp, pointAt, scale, sub as sub2, type XY } from '../../core/geometry/polyline';
import type { SimLink } from '../network/types';
import type { EmergencyOptions, RoadworksOptions, TrafficEventDef, TrafficEventStatus } from './types';
import { MPH, type SceneVehicle, type Place, type Network, landingSite, SCENE_SLOTS, sceneId, lengthOf, oppositeOf, across, type Slot, Responder, Helicopter, EventRun } from './crew';
import { CollisionRun } from './collision';
import { PursuitRun } from './pursuit';
export type { SceneVehicle, Place, Network, Station } from './crew';
export { placeOn } from './crew';


/**
 * A vehicle breaks down. On a motorway it stops on the hard shoulder and on a
 * single carriageway it pulls half onto the verge: traffic slows past it. On
 * other roads with several lanes it stops in the nearside lane and traffic
 * merges past. Recovery arrives after 20–45 min (motorway ~30 min), and the
 * vehicle is towed away about 10 min later.
 */
class BreakdownRun extends EventRun {
  /**
   * lane: stopped in the nearside lane of a road with several lanes (traffic merges past);
   * shoulder: on a motorway hard shoulder; verge: pulled half onto the verge of a
   * single carriageway; squeeze: stopped in the lane of a single carriageway
   * (traffic edges past over the centre line).
   */
  private mode: 'lane' | 'shoulder' | 'verge' | 'squeeze' | null = null;
  private waitFor: number;
  private onScene: number;
  /** Held traffic vehicles (lane mode): the broken-down vehicle and the recovery truck. */
  private car: Vehicle | null = null;
  private truck: Vehicle | null = null;
  /** Where the broken-down vehicle stopped, metres from the event's place along the link. */
  private stopAt = 0;
  /** Scene vehicle (shoulder / verge): s along the link, speed, sideways offset. */
  private prop: { s: number; v: number; lat: number; kind: VehicleKind; colour: number } | null = null;
  private kind: VehicleKind = 'car';
  private colour: number;

  constructor(def: TrafficEventDef) {
    super(def);
    this.waitFor = 0;
    this.onScene = 0;
    this.colour = Math.floor(this.rnd() * 8);
  }

  private get recovering(): boolean { return this.elapsed >= this.waitFor; }
  /** A recovery van for cars and vans, a heavy recovery truck for buses and lorries. */
  private get recoveryKind(): VehicleKind { return this.kind === 'car' || this.kind === 'van' ? 'van' : 'lorry'; }

  protected apply(): void {
    const { link } = this.place!;
    const where = this.def.breakdown?.where ?? 'auto';
    const motorway = link.spec.roadClass === 'motorway' && !link.spec.ramp;
    if (!this.mode) {
      this.mode = link.lanes >= 2 ? (where === 'lane' || !motorway ? 'lane' : 'shoulder') : where === 'lane' ? 'squeeze' : 'verge';
      this.waitFor = motorway ? this.minutes(25, 35) : this.minutes(20, 45);
      this.onScene = this.minutes(8, 12);
    }
    this.car = this.truck = null;
    if (this.mode === 'lane') {
      this.holdCar(!this.started);
    } else {
      this.startProp(!this.started);
      this.addZone();
    }
    this.started = true;
  }

  private started = false;

  private holdCar(fresh: boolean): void {
    const net = this.net!, { link, s } = this.place!;
    const target = s + this.stopAt;
    // Freshly: the vehicle coming up to the spot breaks down (it slows to a stop).
    // After a rebuild: put it back where it stopped.
    this.car = net.engine.holdAt(link.id, 0, Math.min(link.length - 1, target), this.def.number, fresh ? 60 : 15, fresh ? undefined : this.kind);
    if (this.car) { this.kind = this.car.kind; }
    if (this.car && this.recovering) this.holdTruck();
  }

  private holdTruck(): void {
    const net = this.net!, { link } = this.place!;
    if (!this.car || !net.engine.has(this.car)) return;
    const kind = this.recoveryKind;
    const ahead = this.car.s + 2 + VEHICLE_PARAMS[kind].length;
    if (ahead < link.length - 1) this.truck = net.engine.holdAt(link.id, 0, ahead, this.def.number, 0, kind);
  }

  private startProp(fresh: boolean): void {
    const net = this.net!, { link, s } = this.place!;
    const side = this.mode === 'shoulder' ? 0.95 : this.mode === 'verge' ? 0.55 : 0.1;
    const lat = laneOffset(link, 0) + link.laneWidth * side;
    if (fresh) {
      // The vehicle coming up to the spot in the nearside lane pulls over.
      const v = net.engine.nearestBehind(link.id, 0, s, 150);
      if (v && v.s > 20) {
        this.kind = v.kind;
        this.colour = v.id % 8;
        this.prop = { s: v.s, v: v.v, lat: laneOffset(link, 0), kind: v.kind, colour: this.colour };
        this.stopAt = 0;
        net.engine.release(v, true);
        this.targetLat = lat;
        return;
      }
    }
    this.prop = { s: s + this.stopAt, v: 0, lat, kind: this.kind, colour: this.colour };
    this.targetLat = lat;
  }

  private targetLat = 0;

  private addZone(): void {
    const net = this.net!, { link, s } = this.place!;
    // Drivers slow past: to about 50 mph by the hard shoulder, 25 mph past a car on
    // the verge (moving out a little), 10 mph edging round one stopped in the lane.
    const mph = this.mode === 'shoulder' ? 50 : this.mode === 'verge' ? 25 : 10;
    const shift = this.mode === 'verge' ? -0.9 : this.mode === 'squeeze' ? -2.2 : 0;
    const len = VEHICLE_PARAMS[this.kind].length;
    net.engine.addZone(link.id, Math.max(0, s + this.stopAt - len - 50), Math.min(link.length, s + this.stopAt + len / 2 + 6), Math.min(link.speed, mph * MPH), this.def.number, shift);
  }

  protected step(dt: number): void {
    const net = this.net!;
    if (this.elapsed >= this.waitFor + this.onScene) { this.clear(); this.done = true; return; }
    if (this.mode === 'lane') {
      if (!this.car || !net.engine.has(this.car)) { this.holdCar(false); return; }
      this.stopAt = this.car.s - this.place!.s;
      if (this.recovering && !this.truck) this.holdTruck();
    } else if (this.prop) {
      const P = this.prop, stopS = this.place!.s + this.stopAt;
      if (P.v > 0) {
        // Coast to a stop at the spot, easing over onto the shoulder / verge.
        const left = Math.max(0.1, stopS - P.s);
        const dec = Math.min(4, (P.v * P.v) / (2 * left));
        P.v = Math.max(0, P.v - Math.max(dec, 0.5) * dt);
        P.s += P.v * dt;
        if (P.s >= stopS) { P.s = stopS; P.v = 0; }
      }
      P.lat += Math.sign(this.targetLat - P.lat) * Math.min(Math.abs(this.targetLat - P.lat), 0.9 * dt);
      this.stopAt = P.s - this.place!.s;
    }
  }

  clear(): void {
    const net = this.net;
    if (net) {
      for (const v of [this.car, this.truck]) if (v && net.engine.has(v)) net.engine.release(v, true);
      net.engine.clearZones(this.def.number);
    }
    this.car = this.truck = null;
    this.prop = null;
  }

  phase(): string {
    if (this.mode === 'lane' && !this.car) return 'Breaking down…';
    if (!this.recovering) return this.mode === 'shoulder' ? 'On the hard shoulder, waiting for recovery'
      : this.mode === 'verge' ? 'On the verge, waiting for recovery'
        : this.mode === 'squeeze' ? 'Stopped in the road, traffic edging past; waiting for recovery'
          : 'Blocking the nearside lane, waiting for recovery';
    return 'Recovery truck on scene';
  }

  remaining(): number | null {
    return this.mode ? Math.max(0, this.waitFor + this.onScene - this.elapsed) : null;
  }

  blocked(): [number, number] | undefined {
    if (!this.place) return undefined;
    return [this.mode === 'lane' || this.mode === 'squeeze' ? 1 : 0, this.place.link.lanes];
  }

  scene(out: SceneVehicle[]): void {
    if (!this.prop || !this.place || this.done) return;
    const L = this.place.link;
    const at = (s: number, lat: number, kind: VehicleKind, colour: number, k: number) => {
      const { point, dir } = pointAt(L.line, s, L.cum);
      const q = add(point, scale(perp(dir), lat));
      out.push({ id: sceneId(this.def.number, k), kind, colour, x: q[0], y: q[1], heading: Math.atan2(dir[1], dir[0]), hazard: true, level: linkLevel(L, s) });
    };
    at(this.prop.s, this.prop.lat, this.prop.kind, this.prop.colour, 0);
    const k = this.recoveryKind;
    const gap = (VEHICLE_PARAMS[this.prop.kind].length + VEHICLE_PARAMS[k].length) / 2 + 2;
    if (this.recovering && this.prop.v === 0 && this.prop.s + gap < L.length) at(this.prop.s + gap, this.targetLat, k, 0, 1);
  }
}

/**
 * Roadworks. Lanes are coned off over a stretch (a taper in, a line of cones,
 * a taper out) with a lower speed limit: drivers merge out before the taper
 * and stay out until past the works. On a single carriageway with one lane
 * each way the works take one lane and both directions share the other, in
 * turn: under temporary lights (vehicle-actuated: a side gets green when
 * traffic is waiting, all-red until the works are clear) or with the works
 * side giving way to oncoming traffic. 'all' closes the carriageway (both
 * directions of a single carriageway): routes avoid it and the few vehicles
 * that still reach the barriers turn round. The works stay for the hours set
 * (simulated time) or until removed; the duration clock stops while paused,
 * the lights keep working.
 */
class RoadworksRun extends EventRun {
  private mode: 'lanes' | 'shuttle' | 'narrow' | 'closed' = 'lanes';
  /** Lanes coned off on the main carriageway. */
  private closed: number[] = [];
  private offside = false;
  private from = 0;
  private to = 0;
  private taper = 0;
  private mph = 30;
  /** The other half of a single carriageway: its link and the works on it [in, out] (it runs the other way). */
  private opp: { link: SimLink; in: number; out: number } | null = null;
  /** Where each side stops for the lights / gives way. */
  private stopA = 0;
  private stopB = 0;
  /** Temporary lights: the side on green (null: all red while the works clear), seconds in that state, the side next. */
  private green: 'a' | 'b' | null = null;
  private inState = 0;
  private nextSide: 'a' | 'b' = 'a';
  /** Who may go now (give-way control); how long the works side has waited; seconds oncoming traffic holds back. */
  private go = { a: true, b: true };
  private aWait = 0;
  private letThrough = 0;
  private tick = 0;

  private get o(): RoadworksOptions {
    return this.def.roadworks ?? { lanes: 1, length: 250, control: 'lights', hours: null };
  }

  private get end(): number { return this.o.hours == null ? Infinity : this.o.hours * 3600; }

  protected apply(): void {
    const net = this.net!, eng = net.engine, n = this.def.number;
    const { link, s, lane } = this.place!;
    const o = this.o;
    const fast = link.speed >= 26; // 60 mph roads and faster
    this.taper = fast ? 90 : link.speed >= 17 ? 45 : 25;
    // The works, centred on the click, kept clear of the junctions at both ends.
    const L = link.length;
    const want = Math.min(Math.max(o.length, 40), 3000);
    const lo = Math.min(30, L * 0.15), hi = L - Math.min(50, L * 0.2);
    let from = s - want / 2, to = s + want / 2;
    if (to > hi) { from -= to - hi; to = hi; }
    if (from < lo) { to = Math.min(hi, to + lo - from); from = lo; }
    this.from = from; this.to = Math.max(from + 10, to);
    this.taper = Math.min(this.taper, (this.to - this.from) / 3);
    const opp = oppositeOf(net, this.place!);
    this.opp = null;
    if (opp) {
      const a = across(link, this.to, opp.link), b = across(link, this.from, opp.link);
      this.opp = { link: opp.link, in: Math.min(a, b), out: Math.max(a, b) };
    }
    if (o.lanes === 'all') this.mode = 'closed';
    else if (link.lanes >= 2) this.mode = 'lanes';
    else this.mode = this.opp ? 'shuttle' : 'narrow';
    this.mph = this.mode === 'shuttle' || this.mode === 'narrow' ? 20 : fast ? 50 : link.speed >= 17 ? 40 : 30;
    const speed = Math.min(link.speed, this.mph * MPH);
    const lead = fast ? 300 : 80;

    if (this.mode === 'lanes') {
      const k = Math.min(o.lanes as number, link.lanes - 1);
      this.offside = lane > (link.lanes - 1) / 2;
      this.closed = Array.from({ length: k }, (_, i) => (this.offside ? link.lanes - 1 - i : i));
      for (const l of this.closed) eng.closeLane(link.id, l, this.from, this.to, n);
      eng.addZone(link.id, Math.max(0, this.from - lead), this.to, speed, n);
    } else if (this.mode === 'closed') {
      this.closed = Array.from({ length: link.lanes }, (_, i) => i);
      for (const l of this.closed) eng.closeLane(link.id, l, this.from, this.to, n);
      eng.closeLink(link.id, true);
      if (this.opp) {
        const B = this.opp.link;
        for (let l = 0; l < B.lanes; l++) eng.closeLane(B.id, l, this.opp.in, this.opp.out, n);
        eng.closeLink(B.id, true);
      }
    } else if (this.mode === 'shuttle') {
      const B = this.opp!.link;
      this.closed = [0];
      // Traffic on the works side moves over into the oncoming lane past the works.
      const shift = -Math.hypot(...(sub2(pointAt(B.line, (this.opp!.in + this.opp!.out) / 2, B.cum).point,
        pointAt(link.line, (this.from + this.to) / 2, link.cum).point)));
      this.stopA = Math.max(2, this.from - 22);
      this.stopB = Math.max(2, this.opp!.in - 15);
      eng.addZone(link.id, Math.max(0, this.from - lead), this.to, speed, n);
      eng.addZone(link.id, this.from + 5, this.to - 10, speed, n, shift);
      eng.addZone(B.id, Math.max(0, this.opp!.in - lead), this.opp!.out, speed, n);
      this.signals();
    } else {
      // A one-way road with one lane: traffic squeezes past the works, slowly.
      this.closed = [];
      this.offside = false;
      eng.addZone(link.id, Math.max(0, this.from - lead), this.to, speed, n);
      eng.addZone(link.id, this.from, this.to, speed, n, -0.8);
    }
  }

  /** The works side (a) and the oncoming side (b): stretches where a vehicle is "in the works". */
  private inWorks(side: 'a' | 'b') {
    const eng = this.net!.engine;
    return side === 'a'
      ? eng.vehiclesOn(this.place!.link.id, this.stopA + 1, this.to + 10)
      : eng.vehiclesOn(this.opp!.link.id, this.stopB + 1, this.opp!.out + 25);
  }

  /** Vehicles coming up to (or waiting at) a side's stop line. */
  private waiting(side: 'a' | 'b', back: number) {
    const eng = this.net!.engine;
    return side === 'a'
      ? eng.vehiclesOn(this.place!.link.id, this.stopA - back, this.stopA + 1)
      : eng.vehiclesOn(this.opp!.link.id, this.stopB - back, this.stopB + 1);
  }

  /** Put the stop lines of the sides that must wait on the network. */
  private signals(): void {
    const eng = this.net!.engine, owner = -this.def.number;
    eng.clearLaneClosures(owner);
    const A = this.place!.link, B = this.opp!.link;
    const goA = this.o.control === 'lights' ? this.green === 'a' : this.go.a;
    const goB = this.o.control === 'lights' ? this.green === 'b' : this.go.b;
    if (!goA) for (let l = 0; l < A.lanes; l++) eng.closeLane(A.id, l, this.stopA, this.stopA + 1, owner, true);
    if (!goB) for (let l = 0; l < B.lanes; l++) eng.closeLane(B.id, l, this.stopB, this.stopB + 1, owner, true);
  }

  update(dt: number): void {
    // The duration clock stops while paused; the lights keep working.
    if (this.done || !this.place || !this.net) return;
    this.state = this.def.paused ? 'paused' : 'active';
    if (!this.def.paused) this.elapsed += dt;
    this.step(dt);
  }

  protected step(dt: number): void {
    if (this.elapsed >= this.end) { this.clear(); this.done = true; return; }
    if (this.mode === 'shuttle') this.control(dt);
    if (this.mode === 'closed') {
      // The odd vehicle that still reaches the barriers (no other way) turns round.
      this.tick += dt;
      if (this.tick >= 1) {
        this.tick = 0;
        const eng = this.net!.engine;
        const gone = (link: SimLink, at: number) => {
          for (const v of eng.vehiclesOn(link.id, at - 25, at)) if (v.v < 0.3 && v.wait > 8) eng.release(v, true);
        };
        gone(this.place!.link, this.from);
        if (this.opp) gone(this.opp.link, this.opp.in);
      }
    }
  }

  /** Run the temporary lights (or give way) on a shuttle-worked single carriageway. */
  private control(dt: number): void {
    this.inState += dt;
    if (this.o.control === 'giveway') {
      // The works side gives way to oncoming traffic in the works or coming up to
      // them (within ~12 s); oncoming traffic waits for a vehicle already coming through.
      // When the works side has waited a while, oncoming drivers hold back and let its queue through.
      const front = this.waiting('a', 40).some((v) => v.v < 0.5);
      this.aWait = front && !this.go.a ? this.aWait + dt : this.go.a ? this.aWait : 0;
      if (this.aWait > 40) this.letThrough = 15;
      if (this.letThrough > 0) {
        this.letThrough -= dt;
        if (this.go.a) this.aWait = 0;
        if (!this.waiting('a', 60).length) this.letThrough = 0;
      }
      const inB = this.inWorks('b').length > 0;
      const b = inB || (this.letThrough <= 0 && this.waiting('b', 130).some((v) => v.v > 1 || v.s > this.stopB - 15));
      const a = this.inWorks('a').length > 0;
      const go = { a: !b, b: !a && this.letThrough <= 0 };
      if (go.a !== this.go.a || go.b !== this.go.b) { this.go = go; this.signals(); }
      return;
    }
    const MIN_GREEN = 8, MAX_GREEN = 30 + Math.min(30, (this.to - this.from) / 10);
    const other = (x: 'a' | 'b'): 'a' | 'b' => (x === 'a' ? 'b' : 'a');
    if (this.green) {
      const g = this.green;
      if (this.inState >= MIN_GREEN && this.waiting(other(g), 60).length > 0
        && (this.inState >= MAX_GREEN || this.waiting(g, 100).length === 0)) {
        this.green = null; this.nextSide = other(g); this.inState = 0; this.signals();
      }
    } else if (this.inState >= 3 && this.inWorks('a').length === 0 && this.inWorks('b').length === 0) {
      // All red until the works are clear, then green for the side whose turn it is
      // (or the other side, if nobody is waiting there).
      const n = this.nextSide;
      this.green = this.waiting(n, 100).length || !this.waiting(other(n), 100).length ? n : other(n);
      this.inState = 0;
      this.signals();
    }
  }

  clear(): void {
    const net = this.net;
    if (net) {
      const eng = net.engine;
      eng.clearLaneClosures(this.def.number);
      eng.clearLaneClosures(-this.def.number);
      eng.clearZones(this.def.number);
      if (this.mode === 'closed' && this.place) {
        eng.closeLink(this.place.link.id, false);
        if (this.opp) eng.closeLink(this.opp.link.id, false);
      }
      eng.resetWaits();
    }
  }

  phase(): string {
    switch (this.mode) {
      case 'closed': return this.opp ? 'Road closed both ways for roadworks, traffic diverted' : 'Carriageway closed for roadworks, traffic diverted';
      case 'shuttle': {
        if (this.o.control === 'giveway') return `One lane past the works, give way to oncoming traffic · ${this.mph} mph`;
        const light = this.green === 'a' ? 'green on the works side' : this.green === 'b' ? 'green for oncoming traffic' : 'all red while the works clear';
        return `Temporary traffic lights, one lane for both directions (${light}) · ${this.mph} mph`;
      }
      case 'narrow': return `Lane narrowed past the works · ${this.mph} mph`;
      default: {
        const k = this.closed.length;
        const which = k === 1 ? `${this.offside ? 'Offside' : 'Nearside'} lane` : `${k} ${this.offside ? 'offside' : 'nearside'} lanes`;
        return `${which} closed · ${this.mph} mph limit`;
      }
    }
  }

  remaining(): number | null {
    return this.end === Infinity ? null : Math.max(0, this.end - this.elapsed);
  }

  blocked(): [number, number] | undefined {
    if (!this.place) return undefined;
    const n = this.place.link.lanes;
    if (this.mode === 'shuttle') return [1, n + this.opp!.link.lanes];
    if (this.mode === 'closed') return [n + (this.opp?.link.lanes ?? 0), n + (this.opp?.link.lanes ?? 0)];
    return [this.closed.length, n];
  }

  scene(out: SceneVehicle[]): void {
    if (!this.place || this.done) return;
    const A = this.place.link, w = A.laneWidth;
    let k = 0;
    const put = (L: SimLink, s: number, lat: number, kind: DrawnKind, colour = 0, hazard = false, turn = 0) => {
      if (k >= SCENE_SLOTS || s < 0 || s > L.length) return;
      const { point, dir } = pointAt(L.line, s, L.cum);
      const q = add(point, scale(perp(dir), lat));
      out.push({ id: sceneId(this.def.number, k++), kind, colour, x: q[0], y: q[1], heading: Math.atan2(dir[1], dir[0]) + turn, hazard, level: linkLevel(L, s) });
    };
    // A line of cones from (s0, lat0) to (s1, lat1).
    const cones = (L: SimLink, s0: number, s1: number, lat0: number, lat1: number, gap: number) => {
      const n = Math.max(1, Math.round((s1 - s0) / gap));
      for (let i = 0; i <= n; i++) put(L, s0 + ((s1 - s0) * i) / n, lat0 + ((lat1 - lat0) * i) / n, 'cone');
    };
    const fast = A.speed >= 26;
    const along = fast ? 18 : 9;
    const { from, to, taper } = this;
    const out1 = Math.min(taper / 2, 30);
    if (this.mode === 'lanes' || this.mode === 'shuttle' || this.mode === 'narrow') {
      // Cones along the edge of the closed lanes, tapering in from the outer edge.
      let outer: number, edge: number, mid: number;
      if (this.mode === 'narrow') {
        outer = laneOffset(A, 0) + w / 2 - 0.2; edge = outer - 0.9; mid = outer + 0.6;
      } else {
        const first = this.closed[0], last = this.closed[this.closed.length - 1];
        outer = laneOffset(A, first) + (this.offside ? -w / 2 + 0.25 : w / 2 - 0.25);
        edge = laneOffset(A, last) + (this.offside ? w / 2 - 0.3 : -w / 2 + 0.3);
        mid = this.closed.reduce((a, l) => a + laneOffset(A, l), 0) / this.closed.length;
      }
      cones(A, from, from + taper, outer, edge, Math.max(3, taper / 9));
      cones(A, from + taper, to - out1, edge, edge, along);
      cones(A, to - out1, to, edge, outer, Math.max(3, out1 / 4));
      // Works vehicles inside the coned-off area (an impact protection vehicle at the start on fast roads).
      const len = to - from - taper - out1;
      if (this.mode !== 'narrow') {
        if (fast) put(A, from + taper + 12, mid, 'works', 1, true);
        const count = Math.max(1, Math.min(3, Math.floor(len / 250)));
        for (let i = 0; i < count; i++) put(A, from + taper + ((i + 1) * len) / (count + 1), mid, 'works', 0, true);
      } else put(A, (from + to) / 2, mid, 'works', 0, true);
      if (this.mode === 'shuttle') {
        const B = this.opp!.link;
        const lights = this.o.control === 'lights';
        const amber = !this.green && this.inState < 3;
        const colour = (side: 'a' | 'b') => (this.green === side ? 2 : amber && this.nextSide !== side ? 1 : 0);
        if (lights) {
          put(A, this.stopA + 0.5, laneOffset(A, 0) + w / 2 + 0.7, 'signal', colour('a'));
          put(B, this.stopB + 0.5, laneOffset(B, 0) + B.laneWidth / 2 + 0.7, 'signal', colour('b'));
        }
      }
      return;
    }
    // Closed: barriers across every lane, cones across behind them, works vehicles inside.
    const barrier = (L: SimLink, s: number, s1: number) => {
      for (let l = 0; l < L.lanes; l++) put(L, s, laneOffset(L, l), 'barrier', 0, true);
      cones(L, s + 4, s + 4, 0, 0, 1);
      const left = laneOffset(L, 0) + L.laneWidth / 2 - 0.3, right = laneOffset(L, L.lanes - 1) - L.laneWidth / 2 + 0.3;
      cones(L, s + 6, s + 6, left, right, 1.2);
      put(L, Math.min(s1 - 10, s + 25), (left + right) / 2, 'works', 0, true);
    };
    barrier(A, from, to);
    if (this.opp) barrier(this.opp.link, this.opp.in, this.opp.out);
  }
}

/** Compass direction of travel ('northbound', …) of a link at s. */
function bound(L: SimLink, s: number): string {
  const { dir } = pointAt(L.line, s, L.cum);
  const a = (Math.atan2(dir[1], dir[0]) * 180) / Math.PI; // anticlockwise from east
  return a >= -45 && a < 45 ? 'eastbound' : a >= 45 && a < 135 ? 'northbound' : a >= -135 && a < -45 ? 'southbound' : 'westbound';
}

/**
 * The carriageway going the other way at a place: the other half of a single
 * carriageway, or the other carriageway of a dual carriageway (a designed one,
 * or a real one mapped as two one-way roads) running alongside.
 */
function otherCarriageway(net: Network, place: Place): Place | null {
  const same = oppositeOf(net, place);
  if (same) return same;
  const { link } = place;
  if (link.ring) return null;
  const p = pointAt(link.line, place.s, link.cum);
  let best: Place | null = null, bestD = 45;
  for (const L of net.engine.graph.links) {
    if (L.id === link.id || L.ring || L.length < 25 || L.spec.roadClass !== link.spec.roadClass || !!L.spec.ramp !== !!link.spec.ramp) continue;
    const n = nearestOnLine(L.line, p.point, L.cum);
    if (n.along <= 0 || n.along >= L.length) continue;
    const d = pointAt(L.line, n.along, L.cum).dir;
    if (d[0] * p.dir[0] + d[1] * p.dir[1] > -0.8) continue;
    const dist = Math.hypot(n.point[0] - p.point[0], n.point[1] - p.point[1]);
    if (dist < bestD) { bestD = dist; best = { link: L, s: n.along, lane: 0 }; }
  }
  return best;
}

/**
 * A temporary road closure: the stretch of road under the click, between its
 * junctions, is closed in one direction or both. Routes avoid it (traffic is
 * diverted, nothing starts on it), barriers go across it just past the
 * junction it starts at, vehicles already past them drive on out, and the odd
 * one that still reaches them (it had no other way) turns round. A police
 * closure has a police car across the road at the barrier. It reopens after
 * the hours set (simulated time; the clock stops while paused) or when removed.
 */
class ClosureRun extends EventRun {
  /** The closed carriageways and where their barriers stand (metres along). */
  private closedLinks: { link: SimLink; at: number }[] = [];
  private tick = 0;

  private get o() { return this.def.closure ?? { which: 'both' as const, reason: 'planned' as const, hours: null }; }
  private get end(): number { return this.o.hours == null ? Infinity : this.o.hours * 3600; }

  protected apply(): void {
    const eng = this.net!.engine, n = this.def.number;
    const links = [this.place!.link];
    if (this.o.which === 'both') {
      const other = otherCarriageway(this.net!, this.place!);
      if (other) links.push(other.link);
    }
    this.closedLinks = links.map((link) => ({ link, at: Math.min(10, link.length / 4) }));
    for (const { link, at } of this.closedLinks) {
      for (let l = 0; l < link.lanes; l++) eng.closeLane(link.id, l, at, link.length, n);
      eng.closeLink(link.id, true);
    }
  }

  update(dt: number): void {
    if (this.done || !this.place || !this.net) return;
    this.state = this.def.paused ? 'paused' : 'active';
    if (!this.def.paused) this.elapsed += dt;
    this.step(dt);
  }

  protected step(dt: number): void {
    if (this.elapsed >= this.end) { this.clear(); this.done = true; return; }
    // The odd vehicle that still reaches the barriers (it had no other way) turns round.
    this.tick += dt;
    if (this.tick < 1) return;
    this.tick = 0;
    const eng = this.net!.engine;
    for (const { link, at } of this.closedLinks) {
      for (const v of eng.vehiclesOn(link.id, -1, at)) if (v.v < 0.3 && v.wait > 8) eng.release(v, true);
    }
  }

  clear(): void {
    const eng = this.net?.engine;
    if (!eng) return;
    eng.clearLaneClosures(this.def.number);
    for (const { link } of this.closedLinks) eng.closeLink(link.id, false);
    eng.resetWaits();
  }

  phase(): string {
    const who = this.o.reason === 'police' ? 'Closed by police' : 'Road closed';
    const which = this.closedLinks.length > 1 ? 'both ways' : bound(this.place!.link, this.place!.s);
    return `${who} ${which}, traffic diverted`;
  }

  remaining(): number | null {
    return this.end === Infinity ? null : Math.max(0, this.end - this.elapsed);
  }

  blocked(): [number, number] | undefined {
    const n = this.closedLinks.reduce((a, c) => a + c.link.lanes, 0);
    return n ? [n, n] : undefined;
  }

  scene(out: SceneVehicle[]): void {
    if (!this.place || this.done) return;
    let k = 0;
    const put = (L: SimLink, s: number, lat: number, kind: DrawnKind, hazard = false, blue = false, turn = 0) => {
      if (k >= SCENE_SLOTS) return;
      const { point, dir } = pointAt(L.line, s, L.cum);
      const q = add(point, scale(perp(dir), lat));
      out.push({ id: sceneId(this.def.number, k++), kind, colour: 0, x: q[0], y: q[1], heading: Math.atan2(dir[1], dir[0]) + turn, hazard, blue, level: linkLevel(L, s) });
    };
    for (const { link: L, at } of this.closedLinks) {
      for (let l = 0; l < L.lanes; l++) put(L, at, laneOffset(L, l), 'barrier', true);
      const left = laneOffset(L, 0) + L.laneWidth / 2 - 0.3, right = laneOffset(L, L.lanes - 1) - L.laneWidth / 2 + 0.3;
      const n = Math.max(2, Math.round((left - right) / 1.2));
      for (let i = 0; i <= n; i++) put(L, at + 3, left + ((right - left) * i) / n, 'cone');
      // A police car across the road just behind the barrier.
      if (this.o.reason === 'police') put(L, Math.min(L.length - 1, at + 8), (left + right) / 2, 'police', false, true, Math.PI / 2.6);
    }
  }
}

/**
 * A 999 call by the road (see `EmergencyOptions`). The crews come on blue
 * lights from their nearest stations, or from beyond the area, as traffic
 * makes way; they park on the hard shoulder (motorways), half on the verge
 * (single carriageways) or in the nearside lane (other roads with several
 * lanes, which is then closed), and traffic slows past.
 */
class EmergencyRun extends EventRun {
  private call: EmergencyOptions['call'];
  private where: 'shoulder' | 'verge' | 'lane' = 'verge';
  private timed = false;
  private amb: Responder | null = null;
  private fire: Responder | null = null;
  private police: Responder | null = null;
  private heli: Helicopter | null = null;
  private d = { stay: 0, out: 0, fireLeave: 0, recovery: 0, clear: 0, stop: 0 };
  /** The vehicle involved (fire: alight; police: pulled over), off the traffic: metres from the place, speed, offset. */
  private prop: { ds: number; v: number; lat: number; kind: VehicleKind; colour: number } | null = null;
  /** Police stop: the vehicle being pulled over, still in traffic. */
  private suspect: Vehicle | null = null;
  private stopAt = 0;
  private rejoined = false;
  private leaveAt = Infinity;

  constructor(def: TrafficEventDef) {
    super(def);
    this.call = def.emergency?.call ?? 'medical';
  }

  get responders(): Responder[] { return [this.amb, this.fire, this.police].filter((r): r is Responder => !!r); }
  get helicopters(): Helicopter[] { return this.heli ? [this.heli] : []; }

  /** Offset of the hard shoulder / verge / nearside lane where the vehicles stop. */
  private get sideLat(): number {
    const L = this.place!.link, w = L.laneWidth;
    return laneOffset(L, 0) + w * (this.where === 'shoulder' ? 0.95 : this.where === 'verge' ? 0.55 : 0.2);
  }

  private lengthOfProp(): number { return this.prop ? lengthOf(this.prop.kind) : 4.4; }

  protected apply(): void {
    const { link } = this.place!;
    const m = (lo: number, hi: number) => this.minutes(lo, hi);
    if (!this.timed) {
      this.timed = true;
      const motorway = link.spec.roadClass === 'motorway' && !link.spec.ramp;
      this.where = motorway ? 'shoulder' : link.lanes >= 2 ? 'lane' : 'verge';
      if (link.length > 60) this.place!.s = Math.min(Math.max(this.place!.s, 40), link.length - 20);
      const d = this.d;
      const c = this.callout();
      if (this.call === 'medical') {
        this.amb = new Responder('ambulance', 0);
        d.stay = m(15, 30);
        if (this.def.emergency?.air) this.heli = new Helicopter(m(12, 20), m(15, 25), this.rnd() * 2 * Math.PI, 0);
      } else if (this.call === 'fire') {
        this.fire = new Responder('fire', 0);
        this.police = new Responder('police', 1);
        d.out = m(8, 15);
        d.fireLeave = m(5, 10);
        d.recovery = m(15, 25);
        d.clear = m(8, 12);
        this.pullOver(true);
      } else {
        this.police = new Responder('police', 1);
        d.stop = m(10, 20);
        this.findSuspect();
      }
      for (const r of this.responders) if (this.call !== 'police') r.plan(c, this.elapsed);
      this.stopAt = 0;
    } else {
      const c = this.callout();
      for (const r of this.responders) r.reattach(c, this.slotOf(r));
      this.suspect = null;
    }
    this.effects();
  }

  /** Police stop: the next vehicle along the nearside lane is the one to be pulled over; a patrol car comes up behind it. */
  private findSuspect(): void {
    const eng = this.net!.engine, { link, s } = this.place!;
    const v = eng.nearestBehind(link.id, 0, s, Math.min(s, 300));
    if (!v || v.look || v.onPath || v.s < 30 || v.s > s - 40) return;
    this.suspect = v;
    this.police!.planFrom(this.elapsed, { link: link.id, s: Math.max(5, v.s - 22) });
  }

  /** A vehicle coming up to the spot pulls over (fire: it has caught fire); or, on an empty road, one is there. */
  private pullOver(fresh: boolean): void {
    const eng = this.net!.engine, { link, s } = this.place!;
    const v = fresh ? (this.suspect ?? eng.nearestBehind(link.id, 0, s, 150)) : null;
    if (v && eng.has(v) && !v.look && !v.onPath && v.link === link.id) {
      this.prop = { ds: v.s - s, v: v.v, lat: laneOffset(link, 0), kind: v.kind, colour: v.id % 8 };
      this.stopAt = Math.min(link.length - 5 - s, Math.max(this.prop.ds + 10, this.prop.ds + (v.v * v.v) / 5));
      eng.release(v, true);
    } else {
      this.prop = { ds: this.stopAt, v: 0, lat: this.sideLat, kind: 'car', colour: Math.floor(this.rnd() * 8) };
    }
    this.suspect = null;
  }

  private get fireOutAt(): number { return this.fire ? this.fire.arrivedAt + this.d.out : Infinity; }
  private get recoveryAt(): number { return this.fireOutAt + this.d.recovery; }
  private get burning(): boolean { return this.call === 'fire' && this.elapsed < this.fireOutAt; }

  protected step(dt: number): void {
    const eng = this.net!.engine, t = this.elapsed;
    // The vehicle involved coasts to a stop on the hard shoulder / verge.
    if (this.call === 'police' && !this.prop) {
      const s = this.suspect;
      if (!s || !eng.has(s)) {
        if (s || t > 60) { this.suspect = null; this.pullOver(false); this.police!.plan(this.callout(), t); }
        else if (this.police!.state === 'called') this.findSuspect();
      } else {
        // Pulled over once the patrol car is right behind it (or past the spot).
        const p = this.police!.vehicle;
        const gap = p && p.link === s.link && !p.onPath && !s.onPath ? s.s - s.p.length - p.s : Infinity;
        if (gap < 30 || s.onPath || s.link !== this.place!.link.id || s.s > this.place!.s + 60) this.pullOver(true);
      }
    }
    if (this.prop && this.prop.v > 0) {
      const P = this.prop;
      const left = Math.max(0.1, this.stopAt - P.ds);
      P.v = Math.max(0, P.v - Math.max(Math.min(4, (P.v * P.v) / (2 * left)), 0.5) * dt);
      P.ds += P.v * dt;
      if (P.ds >= this.stopAt) { P.ds = this.stopAt; P.v = 0; }
    }
    if (this.prop) this.prop.lat += Math.sign(this.sideLat - this.prop.lat) * Math.min(Math.abs(this.sideLat - this.prop.lat), 0.9 * dt);
    // Crews come and go.
    if (this.call === 'medical') {
      const a = this.amb!;
      const until = Math.max(a.arrivedAt + this.d.stay, this.heli ? this.heli.leaving(false) : 0);
      if (a.onScene && t >= until) a.leave(eng, this.heli ? 'base' : 'hospital', !this.heli && this.rnd() < 0.6);
      if (a.state === 'gone' || a.state === 'leaving') this.leaveAt = Math.min(this.leaveAt, t);
    } else if (this.call === 'fire') {
      if (this.fire!.onScene && t >= this.fireOutAt + this.d.fireLeave) this.fire!.leave(eng, 'base', false);
      if (t >= this.recoveryAt + this.d.clear) this.leaveAt = Math.min(this.leaveAt, t);
    } else if (this.police!.arrived && t >= this.police!.arrivedAt + this.d.stop) {
      // The stopped vehicle drives on; the patrol car follows it off a few seconds later.
      if (!this.rejoined && this.prop) {
        const L = this.place!.link;
        const v = eng.holdAt(L.id, 0, Math.min(L.length - 1, this.place!.s + this.prop.ds + this.lengthOfProp() / 2), this.def.number, 0, this.prop.kind);
        if (v) { eng.release(v, false); this.rejoined = true; this.prop = null; this.leaveAt = t + 4; }
        else if (t > this.police!.arrivedAt + this.d.stop + 60) { this.rejoined = true; this.prop = null; this.leaveAt = t; }
      }
    }
    if (t >= this.leaveAt) {
      for (const r of this.responders) r.leave(eng, 'base', false);
      const crewGone = this.responders.every((r) => !r.onScene);
      const heliGone = !this.heli || this.heli.state === 'outbound' || this.heli.state === 'gone';
      if (crewGone && heliGone) { this.clear(); this.done = true; return; }
    }
    const key = this.effectsKey();
    if (key !== this.lastKey) this.effects();
  }

  private lastKey = '';
  private effectsKey(): string {
    return [!!this.prop, this.prop?.v === 0, this.burning, this.fire?.onScene, this.amb?.onScene, this.police?.onScene, this.leaveAt < Infinity].join();
  }

  /** Lanes closed and speed limits past the scene, as it is now. */
  private effects(): void {
    this.lastKey = this.effectsKey();
    const eng = this.net!.engine, L = this.place!.link, n = this.def.number;
    eng.clearZones(n);
    eng.clearLaneClosures(n);
    const crew = this.responders.some((r) => r.onScene);
    const busy = (this.prop && this.prop.v === 0) || crew;
    if (!busy || this.done) return;
    const front = this.place!.s + this.stopAt + this.lengthOfProp() / 2 + 2;
    const back = this.place!.s + Math.min(this.stopAt, ...this.responders.filter((r) => r.onScene).map((r) => this.slotOf(r).ds)) - 25;
    const from = Math.max(0, back - 60), to = Math.min(L.length, front + 6);
    const fireCrew = !!this.fire?.onScene;
    if (this.where === 'lane' || (this.where === 'shoulder' && (fireCrew || this.burning))) {
      // The nearside lane is closed past the scene.
      eng.closeLane(L.id, 0, Math.max(0, back - 20), to, n);
      eng.addZone(L.id, from, to, Math.min(L.speed, (this.where === 'shoulder' ? 40 : 30) * MPH), n);
    } else if (this.where === 'shoulder') {
      eng.addZone(L.id, from, to, Math.min(L.speed, 50 * MPH), n);
    } else {
      // Single carriageway: past the vehicles on the verge (a fire engine half in the road: edging past).
      eng.addZone(L.id, from, to, Math.min(L.speed, (fireCrew ? 10 : 20) * MPH), n, fireCrew ? -2.2 : -0.9);
    }
  }

  /**
   * Crews park behind the vehicle involved (police behind the fire engine),
   * or where the call is; on a short stretch of road with no room behind, in
   * front of it instead.
   */
  protected slotOf(r: Responder): Slot {
    const L = this.place!.link, lat = this.where === 'shoulder' || this.where === 'verge' ? this.sideLat : laneOffset(L, 0);
    if (this.call === 'medical') return { ds: this.stopAt, lat: this.sideLat };
    const half = this.lengthOfProp() / 2;
    // The fire engine shields the crew from traffic: in the lane beside the hard shoulder.
    const fireLat = this.where === 'shoulder' ? laneOffset(L, 0) + 0.4 : lat;
    const row: { kind: EmergencyKind; lat: number; skew: number }[] = this.call === 'police'
      ? [{ kind: 'police', lat: this.sideLat, skew: 0 }]
      : [{ kind: 'fire', lat: fireLat, skew: this.where === 'shoulder' ? 0.12 : 0 }, { kind: 'police', lat: fireLat, skew: 0 }];
    const need = row.reduce((a, u) => a + EMERGENCY_SIZE[u.kind].length + 3, 2);
    const behind = this.place!.s + this.stopAt - half - need >= 0;
    let ds = behind ? this.stopAt - half - 2 : this.stopAt + half + 3;
    for (const u of row) {
      const len = EMERGENCY_SIZE[u.kind].length;
      const at = behind ? ds - len / 2 : ds + len / 2;
      if (u.kind === r.kind) return { ds: at, lat: u.lat, skew: u.skew };
      ds = behind ? ds - len - 3 : ds + len + 3;
    }
    return { ds: this.stopAt, lat };
  }

  /** The air ambulance lands on open ground near the road (clear of buildings and roads). */
  protected padOf(): { xy: XY; level: number } {
    const L = this.place!.link;
    const s = Math.min(L.length, this.place!.s + this.stopAt);
    const { point, dir } = pointAt(L.line, s, L.cum);
    if (!this.pad || this.padNet !== this.net) {
      this.padNet = this.net;
      const site = landingSite(this.net!, point, dir);
      // (None found: beside the road.)
      this.pad = site ?? add(point, scale(perp(dir), laneOffset(L, 0) + L.laneWidth * 0.5 + 40));
    }
    return { xy: this.pad, level: 0 };
  }
  /** Where it lands, in the current network's metres (found again on a new network: same ground). */
  private pad: XY | null = null;
  private padNet: Network | null = null;

  clear(): void {
    const net = this.net;
    if (net) {
      net.engine.clearZones(this.def.number);
      net.engine.clearLaneClosures(this.def.number);
      net.engine.resetWaits();
    }
    this.prop = null;
  }

  phase(): string {
    const t = this.elapsed;
    const coming = (r: Responder, what: string) => `${what} on the way${r.from ? ` from ${r.from}` : ''} (about ${Math.max(1, Math.round((r.arrival(t) - t) / 60))} min)`;
    const spot = this.where === 'shoulder' ? 'on the hard shoulder' : this.where === 'verge' ? 'by the road' : 'in the nearside lane';
    if (this.call === 'medical') {
      const a = this.amb!;
      const air = this.heli?.state === 'inbound' ? ', air ambulance landing' : this.heli?.state === 'landed' ? ', air ambulance on scene' : '';
      if (!a.arrived) return `Medical emergency ${spot}: ${coming(a, 'ambulance')}${air}`;
      if (a.onScene && a.state !== 'departing') return `Ambulance crew treating a patient ${spot}${air}`;
      return this.heli && this.heli.state !== 'gone' ? 'Patient flown to hospital by air ambulance' : 'Ambulance taking the patient to hospital';
    }
    if (this.call === 'fire') {
      const f = this.fire!;
      if (!f.arrived) return `Vehicle fire ${spot}: ${coming(f, 'fire engine')}`;
      if (this.burning) return `Vehicle fire: fire crew putting it out, ${this.where === 'verge' ? 'traffic edging past' : 'lane closed'}`;
      if (t < this.recoveryAt) return 'Fire out: burnt-out vehicle waiting for recovery';
      return 'Recovery on scene';
    }
    const p = this.police!;
    if (!this.prop && !this.rejoined) return 'Police pulling a vehicle over';
    if (!p.arrived) return `Vehicle stopped ${spot}: ${coming(p, 'police')}`;
    if (!this.rejoined) return `Vehicle stopped by police ${spot}`;
    return 'Police stop over: vehicles driving off';
  }

  remaining(): number | null {
    if (!this.timed) return null;
    const t = this.elapsed;
    if (this.leaveAt < Infinity) return 0;
    if (this.call === 'medical') return Math.max(0, Math.max(this.amb!.arrival(t) + this.d.stay, this.heli ? this.heli.leaving(true) : 0) - t);
    if (this.call === 'fire') return Math.max(0, this.fire!.arrival(t) + this.d.out + this.d.recovery + this.d.clear - t);
    return Math.max(0, this.police!.arrival(t) + this.d.stop - t);
  }

  blocked(): [number, number] | undefined {
    if (!this.place) return undefined;
    const lanes = this.place.link.lanes;
    const closed = this.where === 'lane' || (this.where === 'shoulder' && (this.burning || !!this.fire?.onScene));
    const busy = (this.prop && this.prop.v === 0) || this.responders.some((r) => r.onScene);
    return [busy && closed ? 1 : 0, lanes];
  }

  scene(out: SceneVehicle[]): void {
    if (!this.place || this.done || !this.prop) return;
    const L = this.place.link, P = this.prop;
    const at = (ds: number, lat: number, kind: DrawnKind, colour: number, k: number, hazard: boolean, fire = false) => {
      const s = Math.min(L.length, Math.max(0, this.place!.s + ds));
      const { point, dir } = pointAt(L.line, s, L.cum);
      const q = add(point, scale(perp(dir), lat));
      out.push({ id: sceneId(this.def.number, k), kind, colour, x: q[0], y: q[1], heading: Math.atan2(dir[1], dir[0]), hazard, fire, level: linkLevel(L, s) });
    };
    // Burnt out: drawn in the darkest paint.
    const burnt = this.call === 'fire' && !this.burning && this.fire!.arrived;
    at(P.ds, P.lat, P.kind, burnt ? 1 : P.colour, 0, this.call === 'police', this.burning);
    if (this.call === 'fire' && this.elapsed >= this.recoveryAt) {
      const rk: VehicleKind = P.kind === 'car' || P.kind === 'van' ? 'van' : 'lorry';
      at(P.ds + (lengthOf(P.kind) + lengthOf(rk)) / 2 + 2, this.sideLat, rk, 0, 1, true);
    }
  }
}

export class EventManager {
  private runs = new Map<string, EventRun>();
  private net: Network | null = null;
  /** Events stopped by an error in their own code (id → what went wrong): the rest of the traffic carries on. */
  private failed = new Map<string, string>();

  /**
   * Run one event's code; an error stops that event only (its effects are
   * taken off the road, the panel says what went wrong) instead of the
   * whole simulation.
   */
  private guard(id: string, run: EventRun, fn: () => void): void {
    try { fn(); } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      console.error(`Traffic event ${run.def.type} #${run.def.number} stopped:`, err);
      this.failed.set(id, msg);
      this.runs.delete(id);
      try { run.abandon(); run.clear(); } catch { /* already broken: leave it */ }
    }
  }

  /** The Events panel's list changed: start new events, drop removed ones, take new options. */
  setDefs(defs: TrafficEventDef[]): void {
    const keep = new Set(defs.map((d) => d.id));
    for (const id of this.failed.keys()) if (!keep.has(id)) this.failed.delete(id);
    for (const [id, run] of this.runs) if (!keep.has(id)) { this.runs.delete(id); this.guard(id, run, () => { run.abandon(); run.clear(); }); }
    for (const d of defs) {
      if (this.failed.has(d.id)) continue;
      const run = this.runs.get(d.id);
      if (run) { run.def = d; continue; }
      const r = makeRun(d);
      if (!r) continue;
      this.runs.set(d.id, r);
      if (this.net) this.guard(d.id, r, () => r.attach(this.net!));
    }
  }

  /** A new network (and engine) replaced the old one. */
  attach(net: Network): void {
    this.net = net;
    for (const [id, r] of [...this.runs]) this.guard(id, r, () => { r.detach(); r.attach(net); });
  }

  /** Vehicles held by events, to leave out when traffic moves to a new network. */
  static isEventVehicle(v: Vehicle): boolean { return v.held !== 0 || v.look !== null; }

  update(dt: number): void {
    if (!this.net) return;
    for (const [id, r] of [...this.runs]) this.guard(id, r, () => r.update(dt));
  }

  statuses(): TrafficEventStatus[] {
    const out: TrafficEventStatus[] = [];
    for (const [id, r] of [...this.runs]) this.guard(id, r, () => { out.push(r.status()); });
    for (const [id, msg] of this.failed) out.push({ id, state: 'failed', phase: `Stopped by an error: ${msg}`, elapsed: 0, remaining: null });
    return out;
  }

  scene(): SceneVehicle[] {
    const out: SceneVehicle[] = [];
    for (const [id, r] of [...this.runs]) this.guard(id, r, () => { r.scene(out); r.drawCrew(out); });
    return out;
  }

  get size(): number { return this.runs.size; }
}

function makeRun(d: TrafficEventDef): EventRun | null {
  switch (d.type) {
    case 'breakdown': return new BreakdownRun(d);
    case 'collision': return new CollisionRun(d);
    case 'roadworks': return new RoadworksRun(d);
    case 'closure': return new ClosureRun(d);
    case 'emergency': return new EmergencyRun(d);
    case 'pursuit': return new PursuitRun(d);
    case 'scenario': return new ScenarioRun(d);
    default: return null;
  }
}
