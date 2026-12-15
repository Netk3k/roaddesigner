import { VectorTile } from '@mapbox/vector-tile';
import type { Map as MlMap, MapGeoJSONFeature, PointLike } from 'maplibre-gl';
import { PbfReader } from 'pbf';
import { createLocalProjection } from '../core/geometry/projection';
import { cumulative, nearestOnLine, type XY } from '../core/geometry/polyline';
import { armDirection, connectTolerance, dirToBearing, roadsInBox } from '../core/network/junctionGeometry';
import { routeAlongRoads, type PathGroup, type PathLine } from '../core/network/networkPath';
import type { NearbyRef } from '../core/network/roadNumbers';
import type { CrossingTarget } from '../core/network/roadOps';
import { osmRoadWidth } from '../core/osmRoadClasses';
import { removedIntervalsAlong, removeFromLines } from '../core/network/osmEdits';
import type { DesignDocument, LngLat, OsmArm, OsmRoadAttributes, Road } from '../core/types';
import { NETWORK_SOURCE, RD_FILL_LAYERS, osmLayerId, rdLayerId } from './layers/network';
import { roadPieces } from './networkData';
import { OSM_VECTOR_SOURCE_ID } from '../config/mapProviders';
import { clipLine, lngLatToTile, tileToLngLat } from '../core/geometry/tiles';
import { createSegmentIndex } from '../core/geometry/segmentIndex';
import { haversine, lineLength } from '../core/geometry/measure';

/**
 * Access to real-world (OpenStreetMap) road geometry. Map tiles clip roads at
 * tile edges, so to edit a real road we fetch every z14 tile it passes through,
 * clip each piece to its own tile and stitch the pieces back into whole lines.
 */
const TILE_ZOOM = 14;
const MAX_TILES = 96;
const OSM_FILL_LAYERS = (['tunnel', 'ground', 'bridge'] as const).map((l) => osmLayerId(l, 'fill'));


export interface OsmWay {
  osmId: number;
  attributes: OsmRoadAttributes;
  lines: LngLat[][];
}

export interface OsmHit {
  osmId: number;
  attributes: OsmRoadAttributes;
}

const tileCache = new Map<string, Promise<VectorTile | null>>();

function tileTemplate(map: MlMap): string {
  const src = map.getSource(OSM_VECTOR_SOURCE_ID) as unknown as { tiles?: string[] } | undefined;
  const t = src?.tiles?.[0];
  if (!t) throw new Error('Map tiles are not ready yet.');
  return t;
}

function loadTile(template: string, x: number, y: number, z = TILE_ZOOM): Promise<VectorTile | null> {
  const url = template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
  let p = tileCache.get(url);
  if (!p) {
    p = fetch(url)
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((buf) => (buf ? new VectorTile(new PbfReader(new Uint8Array(buf))) : null))
      .catch(() => null);
    tileCache.set(url, p);
  }
  return p;
}

/**
 * Join line pieces whose ends meet (within `tol` metres). Ends are looked up
 * in a grid, so this stays fast for features split over many tiles.
 */
export function stitch(pieces: LngLat[][], tol = 0.75): LngLat[][] {
  const lines = pieces.filter((l) => l.length >= 2).map((l) => l.slice());
  if (lines.length < 2) return lines;
  const cellDeg = 1e-4; // ~7–11 m, comfortably larger than tol
  const alive = lines.map(() => true);
  const grid = new Map<string, Set<number>>();
  const cellOf = (p: LngLat) => [Math.floor(p[0] / cellDeg), Math.floor(p[1] / cellDeg)];
  const index = (i: number, on: boolean) => {
    for (const p of [lines[i][0], lines[i][lines[i].length - 1]]) {
      const [cx, cy] = cellOf(p);
      const k = `${cx},${cy}`;
      if (on) { if (!grid.has(k)) grid.set(k, new Set()); grid.get(k)!.add(i); } else grid.get(k)?.delete(i);
    }
  };
  lines.forEach((_, i) => index(i, true));
  const near = (p: LngLat, q: LngLat) => haversine(p, q) <= tol;
  /**
   * The one other live line with an end near p. Only where exactly two ends
   * meet (a tile edge, or where the map data split a road): where three or
   * more meet, the roads branch, and none continues another.
   */
  const partner = (i: number, p: LngLat): number | null => {
    const [cx, cy] = cellOf(p);
    let found: number | null = null;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const j of grid.get(`${cx + dx},${cy + dy}`) ?? []) {
        if (j === i || !alive[j]) continue;
        const b = lines[j];
        const ends = (near(p, b[0]) ? 1 : 0) + (near(p, b[b.length - 1]) ? 1 : 0);
        if (!ends) continue;
        if (found !== null || ends > 1) return null;
        found = j;
      }
    }
    if (found === null) return null;
    // (Our own other end there too, a loop: no join.)
    const a = lines[i];
    return near(a[0], a[a.length - 1]) && near(p, a[0]) ? null : found;
  };
  for (let i = 0; i < lines.length; i++) {
    if (!alive[i]) continue;
    let grown = true;
    while (grown) {
      grown = false;
      const a = lines[i];
      for (const atEnd of [true, false]) {
        const p = atEnd ? a[a.length - 1] : a[0];
        const j = partner(i, p);
        if (j === null) continue;
        const b = lines[j];
        index(i, false); index(j, false);
        alive[j] = false;
        if (atEnd) lines[i] = near(p, b[0]) ? [...a, ...b.slice(1)] : [...a, ...b.slice(0, -1).reverse()];
        else lines[i] = near(p, b[b.length - 1]) ? [...b, ...a.slice(1)] : [...b.slice().reverse(), ...a.slice(1)];
        index(i, true);
        grown = true;
        break;
      }
    }
  }
  return lines.filter((_, i) => alive[i]);
}

interface TileLines {
  props: Record<string, unknown>;
  lines: LngLat[][];
  tiles: [number, number][];
}

/**
 * Complete geometry of one feature of a tile layer, found by walking the z14
 * tiles it passes through from a seed point; each tile's piece is clipped to
 * its own tile and the pieces are stitched back together.
 */
async function fetchTileLines(template: string, layerName: string, id: number, seed: LngLat, z = TILE_ZOOM): Promise<TileLines | null> {
  const [sx, sy] = lngLatToTile(seed, z);
  const queue: [number, number][] = [];
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) queue.push([sx + dx, sy + dy]);
  const seen = new Set<string>();
  const found: [number, number][] = [];
  const pieces: LngLat[][] = [];
  let props: Record<string, unknown> | null = null;
  while (queue.length && seen.size < MAX_TILES) {
    const [tx, ty] = queue.shift()!;
    const key = `${tx}/${ty}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (tx < 0 || ty < 0 || tx >= 2 ** z || ty >= 2 ** z) continue;
    const layer = (await loadTile(template, tx, ty, z))?.layers[layerName];
    if (!layer) continue;
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      if (f.id !== id) continue;
      props ??= f.properties as Record<string, unknown>;
      found.push([tx, ty]);
      const E = f.extent;
      for (const ring of f.loadGeometry()) {
        const line: XY[] = ring.map((pt) => [pt.x, pt.y]);
        for (const pt of line) {
          const dx = Math.floor(pt[0] / E), dy = Math.floor(pt[1] / E);
          if (dx || dy) queue.push([tx + Math.sign(dx), ty + Math.sign(dy)]);
        }
        for (const piece of clipLine(line, E)) pieces.push(piece.map(([x, y]) => tileToLngLat(tx, ty, x, y, E, z)));
      }
    }
  }
  if (!props || !pieces.length) return null;
  return { props, lines: stitch(pieces), tiles: found };
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : undefined);

/** Fetch the complete geometry and attributes of one OSM way. */
export async function fetchOsmWay(map: MlMap, osmId: number, seed: LngLat): Promise<OsmWay | null> {
  const template = tileTemplate(map);
  const t = await fetchTileLines(template, 'transportation', osmId, seed);
  if (!t) return null;
  const p = t.props;
  const attributes: OsmRoadAttributes = {
    class: String(p.class), oneway: num(p.oneway), ramp: num(p.ramp), brunnel: str(p.brunnel), layer: num(p.layer),
  };
  // Names and numbers live in the separate label layer, merged across ways.
  const label = (await labelsAlong(template, t.lines, t.tiles))[0];
  if (label) Object.assign(attributes, { name: str(label.props.name), ref: str(label.props.ref) });
  return { osmId, attributes, lines: t.lines };
}

/** Real-road label lines (transportation_name) running along the given lines, best match first. */
async function labelsAlong(template: string, lines: LngLat[][], tiles: [number, number][]): Promise<{ id: number; props: Record<string, unknown> }[]> {
  if (!lines.length) return [];
  const proj = createLocalProjection(lines[0][0]);
  const local = lines.map((l) => l.map(proj.toLocal));
  const near = (p: XY) => local.some((l) => l.length >= 2 && nearestOnLine(l, p).offset < 1.5);
  const hits = new Map<number, { id: number; props: Record<string, unknown>; n: number }>();
  for (const [tx, ty] of tiles) {
    const layer = (await loadTile(template, tx, ty))?.layers.transportation_name;
    if (!layer) continue;
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      if (typeof f.id !== 'number') continue;
      let n = 0;
      for (const ring of f.loadGeometry()) {
        for (const pt of ring) if (near(proj.toLocal(tileToLngLat(tx, ty, pt.x, pt.y, f.extent)))) n++;
      }
      if (n < 2) continue; // one shared node = a side street's label
      const h = hits.get(f.id);
      if (h) h.n += n;
      else hits.set(f.id, { id: f.id, props: f.properties as Record<string, unknown>, n });
    }
  }
  return [...hits.values()].sort((a, b) => b.n - a.n);
}

export interface EditedLabels {
  /** Label features of the base map to hide. */
  hiddenIds: number[];
  /** Replacement labels: the hidden ones minus the removed road sections. */
  features: GeoJSON.Feature[];
}

const labelIdsCache = new Map<string, Promise<{ id: number; props: Record<string, unknown> }[]>>();
const labelLinesCache = new Map<number, Promise<TileLines | null>>();

/**
 * Real road names and numbers follow real-road removals: each base-map label
 * line touching an edited road is hidden and redrawn without the removed parts.
 */
export async function editedLabels(map: MlMap, doc: DesignDocument): Promise<EditedLabels> {
  if (!doc.osmEdits.length) return { hiddenIds: [], features: [] };
  const template = tileTemplate(map);
  const labels = new Map<number, { props: Record<string, unknown>; seed: LngLat }>();
  for (const e of doc.osmEdits) {
    if (!e.original.length) continue;
    const key = `${e.osmId}`;
    let p = labelIdsCache.get(key);
    if (!p) {
      const tiles = new Map<string, [number, number]>();
      for (const l of e.original) for (const pt of l) { const t = lngLatToTile(pt); tiles.set(t.join('/'), t); }
      p = labelsAlong(template, e.original, [...tiles.values()]);
      labelIdsCache.set(key, p);
    }
    for (const l of await p) if (!labels.has(l.id)) labels.set(l.id, { props: l.props, seed: e.original[0][0] });
  }
  const features: GeoJSON.Feature[] = [];
  for (const [id, { props, seed }] of labels) {
    let p = labelLinesCache.get(id);
    if (!p) { p = fetchTileLines(template, 'transportation_name', id, seed); labelLinesCache.set(id, p); }
    const t = await p;
    if (!t) continue;
    const kept = removeFromLines(t.lines, t.lines.map((l) => removedIntervalsAlong(l, doc.osmEdits)), 5);
    for (const line of kept) features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: line }, properties: { ...props, dz: 14 } });
  }
  return { hiddenIds: [...labels.keys()], features };
}

/** Geometry of a real road: the design's edited version if any, otherwise fetched. */
export async function osmWayLines(map: MlMap, doc: DesignDocument, osmId: number, seed: LngLat): Promise<OsmWay | null> {
  const edit = doc.osmEdits.find((e) => e.osmId === osmId);
  if (edit) return { osmId, attributes: edit.attributes, lines: edit.remaining };
  return fetchOsmWay(map, osmId, seed);
}

const box = (p: { x: number; y: number }, r: number): [PointLike, PointLike] => [[p.x - r, p.y - r], [p.x + r, p.y + r]];

function hitFromFeature(f: MapGeoJSONFeature): OsmHit | null {
  const props = f.properties ?? {};
  if (f.source === NETWORK_SOURCE) {
    if (props.kind !== 'osm' || !props.osmId) return null;
    return { osmId: Number(props.osmId), attributes: { class: String(props.class), name: props.name || undefined } };
  }
  if (typeof f.id !== 'number') return null;
  return {
    osmId: f.id,
    attributes: { class: String(props.class), name: typeof props.name === 'string' ? props.name : undefined },
  };
}

/** Real-world road under a screen point (tile roads and edited remainders). */
export function hitTestOsmRoad(map: MlMap, point: { x: number; y: number }, tolerance = 5): OsmHit | null {
  const feats = map.queryRenderedFeatures(box(point, tolerance), { layers: [...OSM_FILL_LAYERS, ...RD_FILL_LAYERS] });
  for (const f of feats) {
    const hit = hitFromFeature(f);
    if (hit) return hit;
  }
  return null;
}

/** Distinct real roads within a screen box. */
export function osmRoadsInBox(map: MlMap, bbox: [PointLike, PointLike]): OsmHit[] {
  const feats = map.queryRenderedFeatures(bbox, { layers: [...OSM_FILL_LAYERS, ...RD_FILL_LAYERS] });
  const seen = new Map<number, OsmHit>();
  for (const f of feats) {
    const hit = hitFromFeature(f);
    if (hit && !seen.has(hit.osmId)) seen.set(hit.osmId, hit);
  }
  return [...seen.values()];
}

/**
 * Real roads leaving a point, captured as junction arms. With `reach` (m, a
 * roundabout's outer radius) every real road running across that circle is
 * an arm, pointing to where it meets the circle.
 */
export async function osmArmsAt(map: MlMap, doc: DesignDocument, position: LngLat, reach = 0): Promise<OsmArm[]> {
  const p = map.project(position);
  const proj = createLocalProjection(position);
  // The search box in pixels: at least 10, and wide enough for the circle.
  const edge = map.project(proj.toLngLat([reach, 0]));
  const hits = osmRoadsInBox(map, box(p, Math.max(10, Math.hypot(edge.x - p.x, edge.y - p.y) + 4)));
  const arms: OsmArm[] = [];
  for (const hit of hits) {
    const way = await osmWayLines(map, doc, hit.osmId, position);
    if (!way) continue;
    const a = way.attributes;
    const width = osmRoadWidth(a.class, { oneway: !!a.oneway, ramp: a.ramp === 1 });
    if (a.brunnel === 'bridge' || a.brunnel === 'tunnel') continue;
    way.lines.forEach((line, li) => {
      const xy = line.map(proj.toLocal);
      const cum = cumulative(xy);
      const total = cum[cum.length - 1];
      const near = nearestOnLine(xy, [0, 0], cum);
      if (near.offset > Math.max(connectTolerance(width / 2) + 1, reach)) return;
      const probe = Math.max(width * 1.5, 12);
      const add = (along: number, sign: 1 | -1, length: number) => {
        if (length <= 1) return;
        const dir = armDirection(xy, cum, along, sign, length, reach, probe);
        arms.push({
          id: `osm:${hit.osmId}:${li}:${sign > 0 ? 'f' : 'b'}`, osmId: hit.osmId, bearing: dirToBearing(dir),
          width, roadClass: a.class, length: Math.min(length, 150), name: a.name,
        });
      };
      add(near.along, 1, total - near.along);
      add(near.along, -1, near.along);
    });
  }
  return arms;
}

/**
 * Real road numbers seen this session, with a position, so numbering can use
 * roads that were on screen earlier (the current view may show only a few).
 */
const seenRefs = new Map<string, NearbyRef & { at: LngLat }>();
const REF_RADIUS_M = 30000;

/** Record road numbers in the loaded tiles (called when the map settles). */
export function collectRefs(map: MlMap): void {
  for (const f of map.querySourceFeatures(OSM_VECTOR_SOURCE_ID, { sourceLayer: 'transportation_name' })) {
    const ref = f.properties?.ref;
    if (typeof ref !== 'string' || !ref || seenRefs.has(ref)) continue;
    const g = f.geometry;
    const first = g.type === 'LineString' ? g.coordinates[0] : g.type === 'MultiLineString' ? g.coordinates[0]?.[0] : null;
    if (first) seenRefs.set(ref, { ref, roadClass: String(f.properties?.class), at: [first[0], first[1]] });
  }
}

/** Real road numbers around the current view, for local-style numbering. */
export function nearbyRefs(map: MlMap): NearbyRef[] {
  collectRefs(map);
  const c = map.getCenter();
  return [...seenRefs.values()]
    .filter((r) => haversine(r.at, [c.lng, c.lat]) < REF_RADIUS_M)
    .map(({ ref, roadClass }) => ({ ref, roadClass }));
}

/** Roads a new road may cross: designed roads (by level) and visible real roads. */
export function crossingTargets(map: MlMap, doc: DesignDocument, line: LngLat[], excludeRoadId?: string, near?: { roads: Road[]; box: [[number, number], [number, number]] }): CrossingTarget[] {
  const targets: CrossingTarget[] = [];
  // Only designed roads whose extent reaches this line's can cross it.
  const lineBox: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of line) { lineBox[0] = Math.min(lineBox[0], x); lineBox[1] = Math.min(lineBox[1], y); lineBox[2] = Math.max(lineBox[2], x); lineBox[3] = Math.max(lineBox[3], y); }
  const candidates = near?.roads ?? (line.length ? roadsInBox(lineBox, doc.roads) : doc.roads);
  for (const road of candidates) {
    if (road.id === excludeRoadId) continue;
    roadPieces(road).forEach((piece, i) =>
      targets.push({ id: `${road.id}#${i}`, line: piece.line, width: road.properties.width, source: 'custom', separated: piece.structure !== null }));
  }
  if (line.length < 2) return targets;
  const pts = line.map((p) => map.project(p));
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const feats = map.queryRenderedFeatures(
    near?.box ?? [[Math.min(...xs) - 5, Math.min(...ys) - 5], [Math.max(...xs) + 5, Math.max(...ys) + 5]],
    { layers: [osmLayerId('ground', 'fill'), rdLayerId('ground', 'fill')] },
  );
  feats.forEach((f, i) => {
    const props = f.properties ?? {};
    if (f.source === NETWORK_SOURCE && props.kind !== 'osm') return;
    const width = osmRoadWidth(String(props.class), { oneway: !!props.oneway, ramp: props.ramp === 1 });
    const geoms: LngLat[][] = f.geometry.type === 'LineString'
      ? [f.geometry.coordinates as LngLat[]]
      : f.geometry.type === 'MultiLineString' ? (f.geometry.coordinates as LngLat[][]) : [];
    geoms.forEach((g, k) => targets.push({ id: `osm${i}_${k}`, line: g, width, source: 'osm' }));
  });
  return targets;
}

/** All distinct real roads under a screen point. */
export function osmHitsAt(map: MlMap, point: { x: number; y: number }, tolerance = 6): OsmHit[] {
  return osmRoadsInBox(map, box(point, tolerance));
}

/**
 * Route along real roads between two clicked points, following the road
 * across however many OSM ways it is split into. Prefers roads of the same
 * class as the clicked ones so the route doesn't cut through side streets.
 */
export function osmRouteBetween(
  map: MlMap,
  a: { point: LngLat; hits: OsmHit[] },
  b: { point: LngLat; hits: OsmHit[] },
): PathGroup[] | null {
  const pa = map.project(a.point), pb = map.project(b.point);
  const pad = 250;
  const feats = map.queryRenderedFeatures(
    [[Math.min(pa.x, pb.x) - pad, Math.min(pa.y, pb.y) - pad], [Math.max(pa.x, pb.x) + pad, Math.max(pa.y, pb.y) + pad]],
    { layers: [...OSM_FILL_LAYERS, ...RD_FILL_LAYERS] },
  );
  const lines: PathLine[] = [];
  for (const f of feats) {
    const hit = hitFromFeature(f);
    if (!hit) continue;
    const g = f.geometry;
    const parts = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    for (const p of parts) if (p.length >= 2) lines.push({ id: hit.osmId, roadClass: hit.attributes.class, line: p as LngLat[] });
  }
  let best: { groups: PathGroup[]; length: number } | null = null;
  for (const ha of a.hits.slice(0, 3)) {
    for (const hb of b.hits.slice(0, 3)) {
      const classes = new Set([ha.attributes.class, hb.attributes.class]);
      const groups = routeAlongRoads(lines, { point: a.point, id: ha.osmId }, { point: b.point, id: hb.osmId }, classes)
        ?? routeAlongRoads(lines, { point: a.point, id: ha.osmId }, { point: b.point, id: hb.osmId });
      if (!groups) continue;
      const length = groups.reduce((s, g) => s + g.points.slice(1).reduce((t, p, i) => t + haversine(g.points[i], p), 0), 0);
      if (!best || length < best.length) best = { groups, length };
    }
  }
  return best?.groups ?? null;
}

// ---- Edits at lower zoom levels ---------------------------------------------

/** Data zoom levels below z14 whose tiles merge and simplify roads differently. */
export const LOW_DATA_ZOOMS = [5, 6, 7, 8, 9, 10, 11, 12, 13];

export interface ZoomedEdits {
  /** Tile feature ids to hide, per data zoom, for the road and label layers. */
  hidden: { transportation: Record<number, number[]>; transportation_name: Record<number, number[]> };
  /** Replacement road lines (the hidden features minus removed parts), tagged with their data zoom `dz`. */
  roads: GeoJSON.Feature[];
  /** Replacement label lines, tagged with `dz`. */
  labels: GeoJSON.Feature[];
}

const metresPerPixel = (z: number, lat: number) => (40075016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** z);

/**
 * Below z14 the map data merges neighbouring OSM ways into longer, simplified
 * lines with different ids, so a removed road would come back on zooming out.
 * For each lower zoom this finds the tile features (roads and their name /
 * number labels) running along removed stretches, hides them for that zoom
 * only and returns their geometry minus the removed parts to draw instead.
 */
export async function zoomedEdits(map: MlMap, doc: DesignDocument, isStale: () => boolean = () => false): Promise<ZoomedEdits | null> {
  const out: ZoomedEdits = { hidden: { transportation: {}, transportation_name: {} }, roads: [], labels: [] };
  const edits = doc.osmEdits.filter((e) => e.original.length);
  if (!edits.length) return out;
  const template = tileTemplate(map);
  const classes = new Set(edits.map((e) => e.attributes.class));
  const names = new Set(edits.flatMap((e) => [e.attributes.name, e.attributes.ref]).filter(Boolean));
  const seed = edits[0].original[0][0];
  const proj = createLocalProjection(seed);
  const removedIndex = createSegmentIndex(edits.flatMap((e) => e.original.map((l) => l.map(proj.toLocal))));
  // How much road was taken away; at zooms where that is only a few pixels the
  // removal can't be seen, so those zooms are left alone (and cost nothing).
  const sum = (ls: LngLat[][]) => ls.reduce((t, l) => t + lineLength(l), 0);
  const removedLength = edits.reduce((t, e) => t + Math.max(0, sum(e.original) - sum(e.remaining)), 0);
  // Keep the page responsive: hand control back to the browser regularly.
  let lastYield = performance.now();
  const breathe = async () => {
    if (performance.now() - lastYield < 12) return;
    await new Promise((r) => setTimeout(r, 0));
    lastYield = performance.now();
  };

  // Highest zoom first: those are the ones seen soonest when zooming out.
  for (const z of LOW_DATA_ZOOMS.slice().reverse()) {
    if (isStale()) return null;
    const mpp = metresPerPixel(z, seed[1]);
    if (removedLength < mpp * 4) break;
    const near = Math.max(2, mpp * 1.5);
    const far = Math.max(3, mpp * 2.5);
    // Tiles the edited roads pass through at this zoom.
    const tiles = new Map<string, [number, number]>();
    for (const e of edits) for (const l of e.original) for (const pt of l) { const t = lngLatToTile(pt, z); tiles.set(t.join('/'), t); }
    for (const layerName of ['transportation', 'transportation_name'] as const) {
      const candidates = new Map<number, { props: Record<string, unknown>; seed: LngLat }>();
      for (const [tx, ty] of tiles.values()) {
        const layer = (await loadTile(template, tx, ty, z))?.layers[layerName];
        if (!layer) continue;
        for (let i = 0; i < layer.length; i++) {
          const f = layer.feature(i);
          if (typeof f.id !== 'number' || candidates.has(f.id)) continue;
          const props = f.properties as Record<string, unknown>;
          if (!classes.has(String(props.class))) continue;
          if (layerName === 'transportation_name' && names.size && !names.has(props.name as string) && !names.has(props.ref as string)) continue;
          // Quick test: a vertex of the feature lies along an edited road.
          let hit: LngLat | null = null;
          for (const ring of f.loadGeometry()) {
            for (const pt of ring) {
              const ll = tileToLngLat(tx, ty, pt.x, pt.y, f.extent, z);
              if (removedIndex.distance(proj.toLocal(ll), near) < near) { hit = ll; break; }
            }
            if (hit) break;
          }
          if (hit) candidates.set(f.id, { props, seed: hit });
          await breathe();
        }
      }
      for (const [id, c] of candidates) {
        if (isStale()) return null;
        await breathe();
        const t = await fetchTileLines(template, layerName, id, c.seed, z);
        if (!t) continue;
        const intervals = t.lines.map((l) => removedIntervalsAlong(l, edits, Math.max(2, mpp), { near, far }));
        if (!intervals.some((iv) => iv.length)) continue;
        (out.hidden[layerName][z] ??= []).push(id);
        const kept = removeFromLines(t.lines, intervals, Math.max(1, mpp));
        for (const line of kept) {
          const p = c.props;
          if (layerName === 'transportation') {
            const cls = String(p.class);
            out.roads.push({
              type: 'Feature', geometry: { type: 'LineString', coordinates: line },
              properties: {
                kind: 'osm', id: `osmz${z}:${id}`, class: cls, ramp: num(p.ramp) ?? 0, oneway: num(p.oneway) ?? 0,
                brunnel: str(p.brunnel) ?? '', layer: num(p.layer) ?? 0,
                width: osmRoadWidth(cls, { oneway: !!p.oneway, ramp: p.ramp === 1 }),
                dual: false, lanes: 0, colour: '#ffffff', name: '', selected: false, dz: z,
              },
            });
          } else {
            out.labels.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: line }, properties: { ...p, dz: z } });
          }
        }
      }
    }
  }
  return out;
}
