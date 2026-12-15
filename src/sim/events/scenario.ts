/**
 * Traffic scenarios: a flow of vehicles the user sends from a start to a
 * destination picked on the map. They drive as ordinary traffic (they queue,
 * give way and divert round closures like anyone else) along the quickest
 * route, leave the road at the destination, and their journey times are
 * kept: the mean, quickest and slowest against the time with the roads to
 * themselves.
 */
import type { Vehicle } from '../engine/engine';
import type { VehicleKind } from '../engine/vehicleTypes';
import { nearestOnLine, slice, type XY } from '../../core/geometry/polyline';
import type { LngLat } from '../../core/types';
import type { SimLink } from '../network/types';
import { EventRun, PLACE_RADIUS, placeOn, type SceneVehicle } from './crew';
import type { ScenarioVehicles, TrafficEventDef, TrafficEventStatus, TripStats } from './types';

const MIX: Record<ScenarioVehicles, [VehicleKind, number][]> = {
  mixed: [['car', 0.74], ['van', 0.14], ['lorry', 0.09], ['bus', 0.03]],
  cars: [['car', 1]],
  vans: [['van', 1]],
  lorries: [['lorry', 1]],
  buses: [['bus', 1]],
};

interface Spot { link: number; s: number }

/**
 * Every carriageway (and both directions of a single carriageway) at a point:
 * the nearest, and any other within a few metres of as near.
 */
export function spotsAt(links: SimLink[], p: XY): Spot[] {
  const best = placeOn(links, p);
  if (!best) return [];
  const out: Spot[] = [];
  const bestD = nearestOnLine(best.link.line, p, best.link.cum).offset;
  for (const L of links) {
    if (L.length < 25) continue;
    let near = false;
    for (const q of L.line) if (Math.abs(q[0] - p[0]) < PLACE_RADIUS + 400 && Math.abs(q[1] - p[1]) < PLACE_RADIUS + 400) { near = true; break; }
    if (!near) continue;
    const n = nearestOnLine(L.line, p, L.cum);
    if (n.offset > bestD + L.lanes * L.laneWidth + 8 || n.along <= 0 || n.along >= L.length) continue;
    // (Only roads running alongside the nearest one: both carriageways, both directions.)
    if (L.id !== best.link.id && Math.abs(L.spec.width - best.link.spec.width) > 0.01 && L.spec.refId !== best.link.spec.refId) continue;
    out.push({ link: L.id, s: Math.min(L.length - 8, Math.max(12, n.along)) });
  }
  if (!out.some((x) => x.link === best.link.id)) out.unshift({ link: best.link.id, s: best.s });
  return out;
}

export class ScenarioRun extends EventRun {
  /** Vehicles on their way: id → when they set off. */
  private driving = new Map<number, number>();
  private sent = 0;
  private arrived = 0;
  private lost = 0;
  private times: number[] = [];
  private budget = 1;
  private route: number[] | null = null;
  private from: Spot | null = null;
  private to: Spot | null = null;
  private free = 0;
  private length = 0;
  private line: LngLat[] | undefined;
  /** Why there is no route ('' when there is one). */
  private problem = '';

  constructor(def: TrafficEventDef) { super(def); }

  private get opts() { return this.def.scenario!; }

  protected apply(): void {
    const net = this.net!, eng = net.engine, links = eng.graph.links;
    this.route = null; this.problem = ''; this.line = undefined;
    const b = net.toLocal(this.opts.to);
    const [x0, y0, x1, y1] = net.bounds;
    const starts = spotsAt(links, net.toLocal(this.def.at));
    const ends = b[0] < x0 || b[0] > x1 || b[1] < y0 || b[1] > y1 ? [] : spotsAt(links, b);
    if (!ends.length) this.problem = b[0] < x0 || b[0] > x1 || b[1] < y0 || b[1] > y1 ? 'The destination is outside the traffic area' : 'No road at the destination';
    else if (!starts.length) this.problem = 'No road at the start';
    else {
      const r = eng.tripRoute(starts, ends);
      if (!r) this.problem = 'No way by road from the start to the destination (one-way roads or closures)';
      else {
        this.route = r.route; this.from = r.from; this.to = r.to;
        let free = 0, len = 0;
        r.route.forEach((l, i) => {
          const L = links[l];
          const a = i === 0 ? r.from.s : 0, e = i === r.route.length - 1 ? r.to.s : L.length;
          len += Math.max(0, e - a);
          free += Math.max(0, e - a) / Math.min(L.speed, 31);
        });
        this.free = free; this.length = len;
        if (net.toLngLat) this.line = routeLine(links, r.route, r.from.s, r.to.s).map(net.toLngLat);
      }
    }
    // Vehicles carried over from the last network: on to the destination again.
    if (this.driving.size) {
      const byId = new Map<number, Vehicle>(eng.vehicles.map((v) => [v.id, v]));
      for (const id of [...this.driving.keys()]) {
        const v = byId.get(id);
        if (!v || !this.to || !eng.setTrip(v, this.to, this.def.number)) { this.driving.delete(id); this.lost++; }
      }
    }
  }

  update(dt: number): void {
    super.update(dt);
    if (this.place && this.net) this.collect();
  }

  /** Journeys that ended. */
  private collect(): void {
    for (const e of this.net!.engine.takeTripEnds(this.def.number)) {
      const t0 = this.driving.get(e.id);
      if (t0 === undefined) continue;
      this.driving.delete(e.id);
      if (e.arrived) { this.arrived++; this.times.push(e.time - t0); } else this.lost++;
    }
    const { count } = this.opts;
    if (count != null && this.sent >= count && this.driving.size === 0 && this.route) this.done = true;
  }

  protected step(dt: number): void {
    if (!this.route || !this.from || !this.to) return;
    const { count, rate, vehicles } = this.opts;
    if (count != null && this.sent >= count) return;
    this.budget = Math.min(this.budget + (dt * rate) / 60, 3);
    const eng = this.net!.engine;
    while (this.budget >= 1 && (count == null || this.sent < count)) {
      const v = eng.startTrip(this.pick(vehicles), this.route, this.from.s, this.to.s, this.def.number);
      if (!v) break; // no room just now: next time
      this.budget -= 1;
      this.sent++;
      this.driving.set(v.id, eng.time);
    }
  }

  private pick(which: ScenarioVehicles): VehicleKind {
    const mix = MIX[which];
    let r = this.rnd();
    for (const [k, w] of mix) { if ((r -= w) <= 0) return k; }
    return mix[0][0];
  }

  /** The vehicles carry on as ordinary traffic. */
  abandon(): void {
    const eng = this.net?.engine;
    if (eng) {
      const byId = new Map<number, Vehicle>(eng.vehicles.map((v) => [v.id, v]));
      for (const id of this.driving.keys()) { const v = byId.get(id); if (v?.trip === this.def.number) eng.endTrip(v); }
    }
    this.driving.clear();
  }

  clear(): void { /* nothing on the road to take away */ }
  scene(_out: SceneVehicle[]): void { /* drawn as traffic */ }
  blocked(): [number, number] | undefined { return undefined; }

  stats(): TripStats {
    const t = this.times;
    return {
      sent: this.sent, arrived: this.arrived, driving: this.driving.size, lost: this.lost,
      mean: t.length ? t.reduce((a, b) => a + b, 0) / t.length : null,
      best: t.length ? Math.min(...t) : null,
      worst: t.length ? Math.max(...t) : null,
      free: this.free, length: this.length,
    };
  }

  phase(): string {
    if (this.problem) return this.problem;
    const { count, rate } = this.opts;
    if (count != null && this.sent >= count) return this.driving.size ? `All ${count} sent · ${this.driving.size} still on the way` : 'All journeys finished';
    return `Sending ${rate} a minute${count != null ? ` · ${this.sent} of ${count} sent` : ` · ${this.sent} sent`}`;
  }

  remaining(): number | null {
    const { count, rate } = this.opts;
    if (count == null || !this.route) return null;
    return Math.max(0, count - this.sent) * (60 / rate) + (this.stats().mean ?? this.free * 1.3);
  }

  status(): TrafficEventStatus {
    const st = super.status();
    if (this.problem && !this.done) { st.state = 'unplaced'; st.phase = this.problem; }
    if (this.done) st.phase = 'All journeys finished';
    st.trips = this.stats();
    st.route = this.line;
    return st;
  }
}

/** The route as a line (local metres), from `s0` on its first link to `s1` on its last. */
function routeLine(links: SimLink[], route: number[], s0: number, s1: number): XY[] {
  const out: XY[] = [];
  route.forEach((l, i) => {
    const L = links[l];
    const a = i === 0 ? s0 : 0, b = i === route.length - 1 ? s1 : L.length;
    if (b <= a) return;
    for (const q of slice(L.line, a, b, L.cum)) {
      const last = out[out.length - 1];
      if (!last || Math.hypot(q[0] - last[0], q[1] - last[1]) > 2) out.push(q);
    }
  });
  return out;
}
