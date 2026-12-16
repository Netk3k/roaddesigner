import { carriagewayWidth } from '../core/roadPresets';
import { cumulative, densify, offsetLineIdx, pointAt, slice, type Interval, type XY } from '../core/geometry/polyline';
import { mixColour, profileAt, roadTapers, type Profile, type RoadTapers } from '../core/network/roadBlend';
import { casingColour, mapColour } from '../core/osmRoadClasses';
import { plateFor } from '../core/network/plates';
import { classRank, isOverhead, junctionShapesLngLat } from '../core/network/junctionGeometry';
import { roadGeometry } from '../core/network/roadGeometry';
import { markingZones, roadMarkings } from '../core/network/laneMarkings';
import { laneZoneSpans } from '../core/network/laneLayout';
import { roadBands } from '../core/network/roadBands';
import { osmRoadWidth } from '../core/osmRoadClasses';
import type { DesignDocument, Road, RoadProperties, StructureSpan } from '../core/types';

type FC = GeoJSON.FeatureCollection;
const fc = (features: GeoJSON.Feature[]): FC => ({ type: 'FeatureCollection', features });

type Piece = { xy: XY[]; structure: StructureSpan['kind'] | null; from: number; under?: boolean };

/** Split a road's centreline (local metres) into ground / bridge / tunnel pieces. */
function roadPiecesXY(road: Road): { pieces: Piece[]; g: ReturnType<typeof roadGeometry> } {
  const g = roadGeometry(road);
  if (g.length === 0) return { pieces: [], g };
  const spans = road.structures
    .map((s) => ({ ...s, from: Math.max(0, s.from), to: Math.min(g.length, s.to) }))
    .filter((s) => s.to - s.from > 0.2)
    .sort((a, b) => a.from - b.from);
  const pieces: Piece[] = [];
  let cursor = 0;
  const push = ([a, b]: Interval, structure: StructureSpan['kind'] | null) => {
    if (b - a < 0.05) return;
    pieces.push({ xy: slice(g.xy, a, b, g.cum), structure, from: a });
  };
  for (const s of spans) {
    if (s.from < cursor) continue;
    push([cursor, s.from], null);
    push([s.from, s.to], s.kind);
    cursor = s.to;
  }
  push([cursor, g.length], null);
  return { pieces, g };
}

/** Cut the ground pieces at the stretches drawn beneath another road (`under`, distances along). */
function splitUnder(pieces: Piece[], g: ReturnType<typeof roadGeometry>, under: Interval[]): Piece[] {
  if (!under.length) return pieces;
  const out: Piece[] = [];
  for (const pc of pieces) {
    const L = cumulative(pc.xy);
    const a = pc.from, b = pc.from + L[L.length - 1];
    if (pc.structure) { out.push(pc); continue; }
    let cursor = a;
    const push = (x: number, y: number, flag: boolean) => {
      if (y - x < 0.05) return;
      out.push({ xy: slice(g.xy, x, y, g.cum), structure: null, from: x, ...(flag ? { under: true } : {}) });
    };
    for (const [u0, u1] of under) {
      const lo = Math.max(a, u0), hi = Math.min(b, u1);
      if (hi - lo < 0.05) continue;
      push(cursor, lo, false);
      push(lo, hi, true);
      cursor = hi;
    }
    push(cursor, b, false);
  }
  return out;
}

/** Split a road's centreline into ground / bridge / tunnel pieces (lon/lat). */
export function roadPieces(road: Road): { line: [number, number][]; structure: StructureSpan['kind'] | null }[] {
  const { pieces, g } = roadPiecesXY(road);
  return pieces.map((p) => ({ line: p.xy.map(g.proj.toLngLat), structure: p.structure }));
}

export interface DrawnLine {
  line: [number, number][];
  structure: StructureSpan['kind'] | null;
  width: number;
  oneway: boolean;
  /** Drawn beneath the roads (the end of a road that runs onto another road). */
  under?: boolean;
  /** Blended map / design colours where the road tapers into another one. */
  fill?: string;
  designFill?: string;
  casing?: string;
}

/**
 * The lines actually drawn for a road. A dual carriageway is two parallel
 * one-way carriageways either side of the centreline, the way real maps draw
 * them: traffic keeps left, so the left one runs with the drawing direction
 * and the right one against it. Where the road tapers into another road at an
 * end, the lines are cut into short steps of narrowing width, converging
 * offset and blending colour.
 */
export function carriageways(road: Road, tapers?: RoadTapers, under: Interval[] = []): DrawnLine[] {
  const p = road.properties;
  const split = roadPiecesXY(road);
  const g = split.g;
  const pieces = splitUnder(split.pieces, g, under);
  const out: DrawnLine[] = [];
  const zones: [number, number][] = [];
  const lead = (p.dual ? carriagewayWidth(p) : p.width) + 4;
  if (tapers?.start) zones.push([0, tapers.start.length + lead]);
  if (tapers?.end) zones.push([g.length - tapers.end.length - lead, g.length]);
  for (const [a, b] of laneZoneSpans(road, tapers)) zones.push([a - lead, b + lead]);
  const plainColours = { fill: mapColour(p.roadClass), designFill: p.colour, casing: casingColour(p.roadClass) };
  for (const pc of pieces) {
    let points = pc.xy;
    let along = cumulative(pc.xy).map((d) => d + pc.from);
    for (const [z0, z1] of zones) {
      const d = densify(points, 2, z0 - pc.from, z1 - pc.from, along.map((x) => x - pc.from));
      points = d.points;
      along = d.along.map((x) => x + pc.from);
    }
    const prof = along.map((a) => profileAt(road, a, g.length, tapers));
    const sides = (p.dual ? [0, 1] : [0]).map((i) => {
      const offs = prof.map((x) => x.cw[i].offset);
      const o = offs.some((d) => Math.abs(d) > 1e-6) ? offsetLineIdx(points, offs) : { points, kept: points.map((_, k) => k) };
      return { i, pts: o.points, kept: o.kept, reverse: i === 1 };
    });
    for (const side of sides) {
      for (const chunk of chunkByProfile(side.pts, side.kept.map((k) => prof[k]), side.i)) {
        const line = chunk.pts.map(g.proj.toLngLat);
        const pr = chunk.profile;
        // Tapers into another road blend into its colour; lane changes are drawn in steps in the road's own.
        const blend = pr.taper && pr.link
          ? {
              fill: mixColour(mapColour(p.roadClass), mapColour(pr.link.roadClass), pr.mix),
              designFill: mixColour(p.colour, pr.link.colour, pr.mix),
              casing: mixColour(casingColour(p.roadClass), casingColour(pr.link.roadClass), pr.mix),
            }
          : chunk.stepped ? plainColours : {};
        out.push({ line: side.reverse ? line.reverse() : line, structure: pc.structure, width: chunk.width, oneway: p.dual || p.oneway, ...(pc.under ? { under: true } : {}), ...blend });
      }
    }
  }
  return out;
}

/**
 * Split a line into the plain part (one run) and the stretches whose width
 * changes (a taper into another road, a lane gained or dropped), drawn as one
 * short overlapping step per densified segment so they narrow and fade
 * smoothly, with no seams between steps.
 */
function chunkByProfile(pts: XY[], prof: Profile[], cw: number): { pts: XY[]; profile: Profile; width: number; stepped: boolean }[] {
  const out: { pts: XY[]; profile: Profile; width: number; stepped: boolean }[] = [];
  const stepped = (i: number) => !!(prof[i].taper || prof[i].vary);
  let i = 0;
  while (i < pts.length - 1) {
    if (!stepped(i) && !stepped(i + 1)) {
      let j = i + 1;
      while (j < pts.length - 1 && !stepped(j + 1)) j++;
      out.push({ pts: pts.slice(i, j + 1), profile: prof[i], width: prof[i].cw[cw].width, stepped: false });
      i = j;
      continue;
    }
    const a = prof[i], b = prof[i + 1];
    const end = Math.min(i + 2, pts.length - 1); // overlap the next step slightly
    out.push({
      pts: pts.slice(i, end + 1),
      profile: { ...a, mix: (a.mix + b.mix) / 2, link: a.link ?? b.link, taper: a.taper || b.taper },
      width: (a.cw[cw].width + b.cw[cw].width) / 2,
      stepped: true,
    });
    i++;
  }
  return out;
}

/**
 * Drawn lines of each road, kept while the road (an immutable object) and its
 * tapers stay the same: redrawing after one edit only recomputes the roads
 * that changed.
 */
const drawnCache = new WeakMap<Road, { key: string; features: GeoJSON.Feature[] }>();

function roadFeatures(road: Road, tapers: RoadTapers | undefined, under: Interval[] = []): GeoJSON.Feature[] {
  const key = tapers || under.length ? JSON.stringify([tapers ?? 0, under]) : '';
  const hit = drawnCache.get(road);
  if (hit && hit.key === key) return hit.features;
  const p = road.properties;
  const features: GeoJSON.Feature[] = carriageways(road, tapers, under).map((piece) => ({
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: piece.line },
    properties: {
      kind: 'custom', id: road.id, class: p.roadClass, ramp: p.ramp ? 1 : 0, oneway: piece.oneway ? 1 : 0,
      brunnel: piece.structure ?? '', layer: piece.structure === 'bridge' ? 1 : piece.structure === 'tunnel' ? -1 : 0,
      width: piece.width, dual: p.dual, lanes: p.dual ? p.lanes / 2 : p.lanes, colour: p.colour,
      ...(piece.fill ? { taper: true, fill: piece.fill, designFill: piece.designFill, casing: piece.casing } : {}),
      ...(piece.under ? { under: 1 } : {}),
      name: p.name,
    },
  }));
  drawnCache.set(road, { key, features });
  return features;
}

/**
 * Lane markings of each road (one multi-line per level and line width), kept
 * while the road, its tapers and the junctions along it stay the same.
 */
const markingCache = new WeakMap<Road, { key: string; features: GeoJSON.Feature[] }>();

/** White lines, or grey ones on a road drawn white or nearly (minor roads), so they still show. */
function inkOn(fill: string): string {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(fill.trim());
  if (!m) return '#ffffff';
  const [r, g, b] = m.slice(1).map((h) => parseInt(h, 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.9 ? '#a4a9b0' : '#ffffff';
}

export function markingFeatures(doc: DesignDocument): FC {
  const features: GeoJSON.Feature[] = [];
  const tapers = designTapers(doc);
  const zones = markingZones(doc);
  for (const road of doc.roads) {
    const t = tapers.get(road.id), z = zones.get(road.id);
    const key = JSON.stringify([t ?? 0, z ?? 0]);
    let hit = markingCache.get(road);
    if (!hit || hit.key !== key) {
      const g = roadGeometry(road);
      const groups = new Map<string, { level: string; width: number; area: boolean; lines: [number, number][][] }>();
      for (const m of roadMarkings(road, t, z)) {
        const level = m.structure === 'bridge' ? 'bridge' : 'ground';
        const k = m.area ? `${level}|area` : `${level}|${m.width}`;
        let grp = groups.get(k);
        if (!grp) groups.set(k, (grp = { level, width: m.width, area: !!m.area, lines: [] }));
        grp.lines.push(m.xy.map(g.proj.toLngLat));
      }
      const ink = { mapInk: inkOn(mapColour(road.properties.roadClass)), designInk: inkOn(road.properties.colour) };
      hit = {
        key,
        features: [...groups.values()].map((grp): GeoJSON.Feature => (grp.area
          ? {
            // Painted shapes (lane arrows).
            type: 'Feature',
            geometry: { type: 'MultiPolygon', coordinates: grp.lines.map((r) => [r]) },
            properties: { id: road.id, level: grp.level, area: 1, class: road.properties.roadClass, ...ink },
          }
          : {
            type: 'Feature',
            geometry: { type: 'MultiLineString', coordinates: grp.lines },
            properties: { id: road.id, level: grp.level, width: grp.width, class: road.properties.roadClass, ...ink },
          })),
      };
      markingCache.set(road, hit);
    }
    for (const f of hit.features) features.push(f);
  }
  return fc(features);
}

/**
 * Carriageway bands of each road (hard shoulders and strips, the
 * central reserve and its barrier): one multi-polygon per level, band and
 * surface, kept while the road, its tapers and the junctions along it stay
 * the same.
 */
const bandCache = new WeakMap<Road, { key: string; features: GeoJSON.Feature[] }>();

export function bandFeatures(doc: DesignDocument): FC {
  const features: GeoJSON.Feature[] = [];
  const tapers = designTapers(doc);
  const zones = markingZones(doc);
  for (const road of doc.roads) {
    const t = tapers.get(road.id), z = zones.get(road.id);
    const key = JSON.stringify([t ?? 0, z ?? 0]);
    let hit = bandCache.get(road);
    if (!hit || hit.key !== key) {
      const g = roadGeometry(road);
      const { bands, barriers } = roadBands(road, t, z);
      const groups = new Map<string, { level: string; band: string; surface: string; rings: [number, number][][] }>();
      for (const b of bands) {
        const level = b.structure === 'bridge' ? 'bridge' : 'ground';
        const k = `${level}|${b.kind}|${b.surface}`;
        let grp = groups.get(k);
        if (!grp) groups.set(k, (grp = { level, band: b.kind, surface: b.surface, rings: [] }));
        grp.rings.push(b.ring.map(g.proj.toLngLat));
      }
      const own: GeoJSON.Feature[] = [...groups.values()].map((grp) => ({
        type: 'Feature',
        geometry: { type: 'MultiPolygon', coordinates: grp.rings.map((r) => [r]) },
        properties: { id: road.id, level: grp.level, band: grp.band, surface: grp.surface, class: road.properties.roadClass },
      }));
      for (const level of ['ground', 'bridge'] as const) {
        const lines = barriers.filter((b) => (b.structure === 'bridge' ? 'bridge' : 'ground') === level).map((b) => b.xy.map(g.proj.toLngLat));
        if (lines.length) {
          own.push({
            type: 'Feature',
            geometry: { type: 'MultiLineString', coordinates: lines },
            properties: { id: road.id, level, band: 'barrier', class: road.properties.roadClass },
          });
        }
      }
      hit = { key, features: own };
      bandCache.set(road, hit);
    }
    for (const f of hit.features) features.push(f);
  }
  return fc(features);
}

/** Drawn remainders of each edited real road. */
const editCache = new WeakMap<object, GeoJSON.Feature[]>();

/** Tapers of every road, recomputed only when the roads or junctions change. */
let tapersMemo: { roads: Road[]; junctions: DesignDocument['junctions']; tapers: Map<string, RoadTapers> } | null = null;

export function designTapers(doc: DesignDocument): Map<string, RoadTapers> {
  if (tapersMemo && tapersMemo.roads === doc.roads && tapersMemo.junctions === doc.junctions) return tapersMemo.tapers;
  const geoms = new Map(doc.roads.map((r) => {
    const g = roadGeometry(r);
    return [r.id, { line: g.line, length: g.length }] as const;
  }));
  const tapers = roadTapers(doc, geoms);
  tapersMemo = { roads: doc.roads, junctions: doc.junctions, tapers };
  return tapers;
}

/** The selected road's drawn lines (for its highlight). */
export function selectionFeatures(doc: DesignDocument, selectedRoadId: string | null): FC {
  const road = selectedRoadId ? doc.roads.find((r) => r.id === selectedRoadId) : undefined;
  return fc(road ? roadFeatures(road, designTapers(doc).get(road.id), markingZones(doc).get(road.id)?.under) : []);
}

/** Gore features, kept while the marking zones (and so the gore) stay the same. */
const goreCache = new WeakMap<object, GeoJSON.Feature[]>();

export function networkFeatures(doc: DesignDocument): FC {
  const features: GeoJSON.Feature[] = [];
  const tapers = designTapers(doc);
  const zones = markingZones(doc);
  for (const road of doc.roads) {
    for (const f of roadFeatures(road, tapers.get(road.id), zones.get(road.id)?.under)) features.push(f);
    // Paved gores where it joins or leaves another road (a slip road's nose).
    const gores = zones.get(road.id)?.gores;
    if (gores?.length) {
      const g = roadGeometry(road);
      for (const gore of gores) {
        const hit = goreCache.get(gore);
        if (hit) { features.push(...hit); continue; }
        const own: GeoJSON.Feature[] = [];
        goreCache.set(gore, own);
        const ring = [...gore.a, ...gore.b.slice().reverse(), gore.a[0]].map(g.proj.toLngLat);
        own.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [ring] },
          properties: { kind: 'custom', id: road.id, gore: 1, class: gore.roadClass, colour: gore.colour },
        });
        // Its nose: the kerb across the wide end, where the grass between the roads begins.
        own.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: [gore.a[gore.a.length - 1], gore.b[gore.b.length - 1]].map(g.proj.toLngLat) },
          properties: { kind: 'custom', id: road.id, goreNose: 1, class: gore.roadClass },
        });
        features.push(...own);
      }
    }
  }
  for (const e of doc.osmEdits) {
    const hit = editCache.get(e);
    if (hit) { for (const f of hit) features.push(f); continue; }
    const own: GeoJSON.Feature[] = [];
    editCache.set(e, own);
    const a = e.attributes;
    for (const line of e.remaining) {
      own.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: line },
        properties: {
          kind: 'osm', id: `osm:${e.osmId}`, osmId: e.osmId, class: a.class, ramp: a.ramp ?? 0, oneway: a.oneway ?? 0,
          brunnel: a.brunnel ?? '', layer: a.layer ?? 0, width: osmRoadWidth(a.class, { oneway: !!a.oneway, ramp: a.ramp === 1 }),
          dual: false, lanes: 0, colour: '#ffffff', name: a.name ?? '', selected: false, dz: 14,
        },
      });
    }
    for (const f of own) features.push(f);
  }
  return fc(features);
}

const labelCache = new WeakMap<Road, GeoJSON.Feature>();

/**
 * Label lines for designed roads in the OpenMapTiles `transportation_name`
 * schema (labels of edited real roads come from the map data: see osm.ts).
 */
export function labelFeatures(doc: DesignDocument): FC {
  const features: GeoJSON.Feature[] = [];
  const props = (p: RoadProperties) => {
    const r = p.ref.trim();
    return {
      class: p.roadClass, name: p.name.trim() || undefined, ref: r || undefined,
      ref_length: r ? Math.min(6, r.length) : undefined, oneway: p.oneway ? 1 : 0,
      plate: r ? plateFor(p) : undefined, designed: true,
    };
  };
  for (const road of doc.roads) {
    const p = road.properties;
    if (!p.name.trim() && !p.ref.trim()) continue;
    let f = labelCache.get(road);
    if (!f) {
      f = {
        type: 'Feature',
        // One label line along the centreline: on a dual carriageway it sits on
        // the central reserve, between the two carriageways.
        geometry: { type: 'LineString', coordinates: roadGeometry(road).line },
        properties: props(p),
      };
      labelCache.set(road, f);
    }
    features.push(f);
  }
  return fc(features);
}

/** Map features of each junction's shapes (the shapes are cached while nothing near the junction changes). */
const junctionCache = new WeakMap<object, GeoJSON.Feature[]>();

export function junctionFeatures(doc: DesignDocument): FC {
  const features: GeoJSON.Feature[] = [];
  for (const j of doc.junctions) {
    const result = junctionShapesLngLat(j, doc.roads);
    let own = junctionCache.get(result);
    if (!own) {
      own = oneJunction(j.id, result.shapes, result.toLL);
      // An overhead roundabout is drawn at bridge level, over the roads beneath.
      if (isOverhead(j)) for (const f of own) f.properties = { ...f.properties, level: 'bridge' };
      junctionCache.set(result, own);
    }
    for (const f of own) features.push(f);
  }
  return fc(features);
}

function oneJunction(id: string, shapes: ReturnType<typeof junctionShapesLngLat>['shapes'], toLL: (xy: XY) => [number, number]): GeoJSON.Feature[] {
  const features: GeoJSON.Feature[] = [];
  const majorClass = shapes.arms.reduce((m, a) => (classRank(a.roadClass) > classRank(m) ? a.roadClass : m), 'minor');
  for (const f of shapes.fills) {
    features.push({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: f.hole ? [f.ring.map(toLL), f.hole.map(toLL)] : [f.ring.map(toLL)] },
      properties: { part: f.onTop ? 'ring' : 'area', class: f.roadClass, colour: f.colour, junctionId: id },
    });
  }
  for (const k of shapes.kerbs) {
    features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: k.map(toLL) }, properties: { part: 'kerb', class: majorClass } });
  }
  for (const g of shapes.medianGaps) {
    features.push({
      type: 'Feature', geometry: { type: 'LineString', coordinates: g.line.map(toLL) },
      properties: { part: 'median-gap', class: g.roadClass, colour: g.colour, medianWidth: g.medianWidth },
    });
  }
  for (const i of shapes.islands) {
    features.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [i.ring.map(toLL)] }, properties: { part: 'island', painted: i.painted, junctionId: id, class: majorClass } });
  }
  for (const k of shapes.islandKerbs) {
    features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: k.map(toLL) }, properties: { part: 'island-kerb', class: majorClass } });
  }
  for (const m of shapes.markings) {
    features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: m.line.map(toLL) }, properties: { part: 'marking', kind: m.kind } });
  }
  return features;
}

/** Point on a road at a distance, as lon/lat (used by tools). */
export function roadPointAt(road: Road, along: number): [number, number] {
  const g = roadGeometry(road);
  return g.proj.toLngLat(pointAt(g.xy, along, g.cum).point);
}
