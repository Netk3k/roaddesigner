import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { clipLine, lngLatToTile, tileToLngLat } from '../../core/geometry/tiles';
import type { LngLat } from '../../core/types';
import type { XY } from './types';

/**
 * Real roads for the simulation, read straight from the z14 vector tiles the
 * map displays (works in a Web Worker). Each tile's lines are clipped to the
 * tile so neighbouring tiles join exactly at their shared edge.
 */
export const SIM_TILE_ZOOM = 14;

export interface TileRoad {
  id: string;
  props: Record<string, unknown>;
  /** Lines in lon/lat, clipped to the tile. */
  lines: LngLat[][];
}

export interface TileKey { x: number; y: number }

/** Tiles covering a lon/lat box. */
export function tilesForBounds(west: number, south: number, east: number, north: number, z = SIM_TILE_ZOOM): TileKey[] {
  const [x0, y0] = lngLatToTile([west, north], z);
  const [x1, y1] = lngLatToTile([east, south], z);
  const out: TileKey[] = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push({ x, y });
  return out;
}

/** Lon/lat box covered by a set of tiles: [west, south, east, north]. */
export function tilesBounds(tiles: TileKey[], z = SIM_TILE_ZOOM): [number, number, number, number] {
  const xs = tiles.map((t) => t.x), ys = tiles.map((t) => t.y);
  const nw = tileToLngLat(Math.min(...xs), Math.min(...ys), 0, 0, 1, z);
  const se = tileToLngLat(Math.max(...xs) + 1, Math.max(...ys) + 1, 0, 0, 1, z);
  return [nw[0], se[1], se[0], nw[1]];
}

/** An emergency-service base on the map (OpenMapTiles `poi`). */
export interface TileStation {
  kind: 'hospital' | 'fire' | 'police';
  name: string;
  at: LngLat;
}

/** What the simulation reads from one z14 tile. */
export interface DecodedTile {
  roads: TileRoad[];
  stations: TileStation[];
  /** Building outlines (rings in lon/lat): where trips start and end; open ground for a helicopter. */
  buildings: LngLat[][];
  /** Industrial, commercial and retail areas (rings): their buildings take deliveries. */
  goodsAreas: LngLat[][];
  /** Shops, hospitals, pubs, filling stations…: buildings next to them take deliveries. */
  goodsPoints: LngLat[];
}

/** Land use whose buildings take deliveries (OpenMapTiles `landuse` classes). */
const GOODS_LANDUSE = new Set(['industrial', 'commercial', 'retail', 'railway', 'hospital']);
/** Places that take deliveries (OpenMapTiles `poi` classes). */
const GOODS_POI = new Set([
  'hospital', 'shop', 'grocery', 'clothing_store', 'alcohol_shop', 'hardware', 'furniture', 'garden_centre', 'fuel', 'car',
  'restaurant', 'fast_food', 'cafe', 'beer', 'bar', 'pharmacy', 'bakery', 'butcher', 'department_store', 'warehouse',
]);

const readTile = (data: ArrayBuffer | Uint8Array) => new VectorTile(new PbfReader(data instanceof Uint8Array ? data : new Uint8Array(data)));

/** Decode a z14 tile's roads and emergency stations. */
export function decodeTile(data: ArrayBuffer | Uint8Array, tile: TileKey, z = SIM_TILE_ZOOM): DecodedTile {
  const vt = readTile(data);
  return { roads: roadsOf(vt, tile, z), stations: stationsOf(vt, tile, z), buildings: buildingsOf(vt, tile, z), ...goodsOf(vt, tile, z) };
}

/** Decode the `transportation` layer of a z14 tile. */
export function decodeTileRoads(data: ArrayBuffer | Uint8Array, tile: TileKey, z = SIM_TILE_ZOOM): TileRoad[] {
  return roadsOf(readTile(data), tile, z);
}

/**
 * Hospitals (not clinics), fire stations and police stations in a tile's
 * `poi` layer. Points only; the same place can be in a neighbouring tile's
 * buffer too (see `mergeStations`).
 */
export function decodeTileStations(data: ArrayBuffer | Uint8Array, tile: TileKey, z = SIM_TILE_ZOOM): TileStation[] {
  return stationsOf(readTile(data), tile, z);
}

function buildingsOf(vt: VectorTile, tile: TileKey, z: number): LngLat[][] {
  const layer = vt.layers.building;
  if (!layer) return [];
  const out: LngLat[][] = [];
  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i);
    if (f.type !== 3) continue;
    for (const ring of f.loadGeometry()) if (ring.length >= 3) out.push(ring.map((p) => tileToLngLat(tile.x, tile.y, p.x, p.y, f.extent, z)));
  }
  return out;
}

function goodsOf(vt: VectorTile, tile: TileKey, z: number): Pick<DecodedTile, 'goodsAreas' | 'goodsPoints'> {
  const goodsAreas: LngLat[][] = [], goodsPoints: LngLat[] = [];
  const lu = vt.layers.landuse;
  for (let i = 0; i < (lu?.length ?? 0); i++) {
    const f = lu!.feature(i);
    if (f.type !== 3 || !GOODS_LANDUSE.has(String(f.properties.class))) continue;
    for (const ring of f.loadGeometry()) if (ring.length >= 3) goodsAreas.push(ring.map((p) => tileToLngLat(tile.x, tile.y, p.x, p.y, f.extent, z)));
  }
  const poi = vt.layers.poi;
  for (let i = 0; i < (poi?.length ?? 0); i++) {
    const f = poi!.feature(i);
    if (f.type !== 1 || !GOODS_POI.has(String(f.properties.class))) continue;
    const pt = f.loadGeometry()[0]?.[0];
    if (!pt || pt.x < 0 || pt.y < 0 || pt.x > f.extent || pt.y > f.extent) continue;
    goodsPoints.push(tileToLngLat(tile.x, tile.y, pt.x, pt.y, f.extent, z));
  }
  return { goodsAreas, goodsPoints };
}

function stationsOf(vt: VectorTile, tile: TileKey, z: number): TileStation[] {
  const layer = vt.layers.poi;
  if (!layer) return [];
  const out: TileStation[] = [];
  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i);
    if (f.type !== 1) continue;
    const p = f.properties as Record<string, unknown>;
    const kind = p.class === 'hospital' && p.subclass === 'hospital' ? 'hospital' : p.class === 'fire_station' ? 'fire' : p.class === 'police' ? 'police' : null;
    if (!kind) continue;
    const pt = f.loadGeometry()[0]?.[0];
    if (!pt || pt.x < 0 || pt.y < 0 || pt.x > f.extent || pt.y > f.extent) continue; // in the tile's buffer: its own tile has it
    out.push({ kind, name: String(p.name ?? p['name:en'] ?? ''), at: tileToLngLat(tile.x, tile.y, pt.x, pt.y, f.extent, z) });
  }
  return out;
}

/**
 * One entry per station: points of the same kind within `radius` metres
 * (a hospital campus mapped as several buildings, a station on a tile edge)
 * are one station.
 */
export function mergeStations(list: TileStation[], radius = 150): TileStation[] {
  const out: TileStation[] = [];
  for (const s of list) {
    const k = Math.cos((s.at[1] * Math.PI) / 180) * 111320;
    const near = out.find((o) => o.kind === s.kind && Math.hypot((o.at[0] - s.at[0]) * k, (o.at[1] - s.at[1]) * 111320) < radius);
    if (near) { if (!near.name && s.name) near.name = s.name; continue; }
    out.push({ ...s });
  }
  return out;
}

function roadsOf(vt: VectorTile, tile: TileKey, z: number): TileRoad[] {
  const layer = vt.layers.transportation;
  if (!layer) return [];
  const out: TileRoad[] = [];
  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i);
    if (f.type !== 2) continue; // lines only
    const E = f.extent;
    const lines: LngLat[][] = [];
    for (const ring of f.loadGeometry()) {
      const line: XY[] = ring.map((p) => [p.x, p.y]);
      for (const piece of clipLine(line, E)) lines.push(piece.map(([x, y]) => tileToLngLat(tile.x, tile.y, x, y, E, z)));
    }
    if (lines.length) out.push({ id: String(f.id ?? `${tile.x}/${tile.y}/${i}`), props: f.properties as Record<string, unknown>, lines });
  }
  return out;
}

export type TileFetcher = (url: string) => Promise<ArrayBuffer | null>;

const defaultFetcher: TileFetcher = (url) => fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null);

/** Fetch and decode the roads of every tile covering a box. Missing tiles are skipped. */
export async function loadRoadsForTiles(template: string, tiles: TileKey[], fetcher: TileFetcher = defaultFetcher, z = SIM_TILE_ZOOM): Promise<TileRoad[]> {
  const results = await Promise.all(tiles.map(async (t) => {
    const url = template.replace('{z}', String(z)).replace('{x}', String(t.x)).replace('{y}', String(t.y));
    const buf = await fetcher(url);
    return buf ? decodeTileRoads(buf, t, z) : [];
  }));
  return results.flat();
}
