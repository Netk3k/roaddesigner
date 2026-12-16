import { haversine } from '../geometry/measure';
import { mapColour } from '../osmRoadClasses';
import { reserveWidth } from '../roadPresets';
import type { DesignDocument, Junction, LngLat, Road } from '../types';
import { classRank, junctionArms } from './junctionGeometry';
import { baseLanes, laneZoneSpans, ownCarriageways, type Carriageway } from './laneLayout';

/**
 * Where a road runs straight on into another road of a different class or
 * cross-section (a motorway becoming an A road, a dual carriageway becoming
 * single, an A road becoming a country road…), the bigger road tapers into
 * the smaller one over a short distance, as real roads do: its width narrows,
 * a dual's carriageways converge onto the single road and its colour fades to
 * the other road's, so the two blend without a step or a bulging road end.
 */
export interface EndLink {
  width: number;
  dual: boolean;
  reserve: number;
  /** Lanes in each direction (a dual road's per carriageway). */
  lanes: number;
  roadClass: string;
  /** Design-mode colour of the other road. */
  colour: string;
}

export interface Taper {
  link: EndLink;
  /** Length of the transition, metres from the road end. */
  length: number;
}

export interface RoadTapers {
  start?: Taper;
  end?: Taper;
}

const END_MATCH_M = 1.5;

function linkOf(r: Road): EndLink {
  const p = r.properties;
  const b = baseLanes(p);
  return { width: p.width, dual: p.dual, reserve: reserveWidth(p), lanes: Math.max(1, Math.floor(p.dual || p.oneway ? b.fwd : Math.min(b.fwd, b.back))), roadClass: p.roadClass, colour: p.colour };
}

/** Does `own` blend into `link` (the bigger / higher road transitions, the other stays as it is)? */
export function tapersInto(own: EndLink, link: EndLink): boolean {
  if (own.dual && !link.dual) return true;
  if (!own.dual && link.dual) return false;
  const dw = own.width - link.width;
  if (Math.abs(dw) > 0.3) return dw > 0;
  return classRank(own.roadClass) > classRank(link.roadClass);
}

/**
 * Length of the taper (m). Where lanes end (a three-lane road becoming two)
 * each one runs out over about 110 m on fast roads and 55 m on slower ones,
 * like a lane drop, so the change reads smoothly.
 */
export function taperLength(own: EndLink, link: EndLink, roadLength: number, fast = true): number {
  const dw = Math.max(0, own.width - link.width) + (own.dual && !link.dual ? own.reserve * 2 : 0);
  const dropped = link.lanes ? Math.max(0, own.lanes - link.lanes) : 0;
  return Math.min(Math.max(40, dw * 4, dropped * (fast ? 110 : 55)), roadLength * 0.45);
}

/** The tapers of every road whose end continues into exactly one other road. */
export function roadTapers(doc: DesignDocument, lengths: Map<string, { line: [number, number][]; length: number }>): Map<string, RoadTapers> {
  const out = new Map<string, RoadTapers>();
  // Road ends and junctions by grid cell (about 11 m), so each end only looks at those close by.
  const CELL = 1e-4;
  const cell = (p: LngLat) => [Math.floor(p[0] / CELL), Math.floor(p[1] / CELL)];
  const grid = new Map<string, { road: Road; at: LngLat }[]>();
  const jGrid = new Map<string, Junction[]>();
  const put = <T,>(g: Map<string, T[]>, p: LngLat, v: T) => {
    const [x, y] = cell(p), k = `${x},${y}`;
    const list = g.get(k);
    if (list) list.push(v); else g.set(k, [v]);
  };
  const around = <T,>(g: Map<string, T[]>, p: LngLat): T[] => {
    const [x, y] = cell(p), found: T[] = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) found.push(...(g.get(`${x + dx},${y + dy}`) ?? []));
    return found;
  };
  for (const r of doc.roads) {
    if (r.controlPoints.length < 2) continue;
    put(grid, r.controlPoints[0], { road: r, at: r.controlPoints[0] });
    put(grid, r.controlPoints[r.controlPoints.length - 1], { road: r, at: r.controlPoints[r.controlPoints.length - 1] });
  }
  for (const j of doc.junctions) put(jGrid, j.position, j);
  for (const road of doc.roads) {
    const g = lengths.get(road.id);
    if (!g || g.length < 10) continue;
    const own = linkOf(road);
    const tapers: RoadTapers = {};
    (['start', 'end'] as const).forEach((which) => {
      const P = which === 'start' ? g.line[0] : g.line[g.line.length - 1];
      let link: EndLink | null = null;
      const j = around(jGrid, P).find((x) => haversine(x.position, P) < 2.5);
      if (j) {
        // A junction with just this road and one other: a continuation.
        if (j.control === 'roundabout') return;
        const arms = junctionArms(j, doc.roads).filter((a) => a.roadId !== road.id);
        if (arms.length !== 1) return;
        const a = arms[0];
        const other = a.roadId ? doc.roads.find((r) => r.id === a.roadId) : undefined;
        link = other ? linkOf(other) : { width: a.halfWidth * 2, dual: false, reserve: 0, lanes: 0, roadClass: a.roadClass, colour: mapColour(a.roadClass) };
      } else {
        const others = [...new Set(around(grid, P).filter((e) => e.road.id !== road.id && haversine(e.at, P) < END_MATCH_M).map((e) => e.road))];
        if (others.length !== 1) return;
        link = linkOf(others[0]);
      }
      if (!link || !tapersInto(own, link)) return;
      tapers[which] = { link, length: taperLength(own, link, g.length, (road.properties.speedUnit === 'km/h' ? road.properties.speedLimit / 1.609 : road.properties.speedLimit) > 40) };
    });
    if (tapers.start || tapers.end) out.set(road.id, tapers);
  }
  return out;
}

export interface Profile {
  /** Carriageways as drawn here (a dual road's two, drawing direction first; or the one road). */
  cw: Carriageway[];
  /** The road's own carriageways here, before blending into the next road. */
  own: Carriageway[];
  /** 0 = the road's own look, 1 = the linked road's look (for colour blending). */
  mix: number;
  link?: EndLink;
  /** Drawn as part of the taper (it, or just before it so the plain road's rounded end is hidden). */
  taper?: boolean;
  /** Width changing where a lane is gained or dropped (drawn in short steps). */
  vary?: boolean;
}

const smooth = (x: number) => x * x * (3 - 2 * x);

/** Cross-section of a road at a distance along it, including lane changes and any tapers at its ends. */
export function profileAt(road: Road, along: number, length: number, tapers: RoadTapers | undefined): Profile {
  const p = road.properties;
  const own = ownCarriageways(road, along, tapers);
  const lead = own[0].width + 2;
  const vary = laneZoneSpans(road, tapers).some(([a, b]) => along > a - lead && along < b + lead);
  let profile: Profile = { cw: own, own, mix: 0, ...(vary ? { vary } : {}) };
  for (const [taper, u] of [[tapers?.start, along], [tapers?.end, length - along]] as const) {
    if (!taper || u >= taper.length + lead) continue;
    const t = smooth(Math.min(1, Math.max(0, u) / taper.length)); // 0 at the joint → 1 where the taper ends
    const l = taper.link;
    const linkWidth = l.dual ? (l.width - l.reserve) / 2 : l.width;
    const linkOffset = p.dual && l.dual ? (l.reserve + linkWidth) / 2 : 0;
    // A dual meeting a single road: each carriageway ends up covering the single road.
    const targetWidth = p.dual && !l.dual ? l.width : linkWidth;
    profile = {
      cw: own.map((c, i) => {
        const target = i === 1 ? -linkOffset : linkOffset;
        return { offset: target + (c.offset - target) * t, width: targetWidth + (c.width - targetWidth) * t };
      }),
      own,
      mix: 1 - t,
      link: l,
      taper: true,
      ...(vary ? { vary } : {}),
    };
  }
  return profile;
}

/** Linear blend of two #rrggbb colours. */
export function mixColour(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const ch = (v: number, s: number) => (v >> s) & 255;
  const m = (s: number) => Math.round(ch(pa, s) + (ch(pb, s) - ch(pa, s)) * t);
  return `#${((1 << 24) | (m(16) << 8 * 2) | (m(8) << 8) | m(0)).toString(16).slice(1)}`;
}
