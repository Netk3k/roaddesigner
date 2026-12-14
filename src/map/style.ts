import type { LayerSpecification, StyleSpecification } from 'maplibre-gl';
import { OSM_VECTOR_STYLE_URL, SATELLITE_PROVIDER } from '../config/mapProviders';
import { osmRoadLayers } from './layers/osmRoads';

export const SATELLITE_SOURCE = 'satellite';
export const SATELLITE_LAYER = 'satellite-imagery';

export interface ComposedStyle {
  style: StyleSpecification;
  /** Base map layers (land use, water, buildings…) shown only on the street map. */
  streetLayerIds: string[];
  /** Label/icon layers, shown on either basemap when labels are enabled. */
  labelLayerIds: string[];
}

/**
 * Builds one style containing both basemaps so switching between streets and
 * satellite only toggles visibility: custom road layers are never torn down.
 *
 *   background → satellite raster → OSM base layers → OSM roads (true scale)
 *   → buildings → labels → (custom road layers added by MapController)
 */
export async function composeStyle(latitude: number): Promise<ComposedStyle> {
  const res = await fetch(OSM_VECTOR_STYLE_URL);
  if (!res.ok) throw new Error(`Map style request failed (${res.status})`);
  const base = (await res.json()) as StyleSpecification;

  // Fixed-pixel road layers are replaced by true-scale OSM road layers.
  // Rail, paths, road-area fills and one-way arrows are kept.
  const isReplacedRoadLayer = (l: LayerSpecification) =>
    l.type === 'line' &&
    'source-layer' in l && l['source-layer'] === 'transportation' &&
    !/rail|path_pedestrian/.test(l.id);

  const layers: LayerSpecification[] = [];
  let roadsInserted = false;
  for (const layer of base.layers) {
    if (isReplacedRoadLayer(layer)) continue;
    if (!roadsInserted && layer.id === 'building') {
      layers.push(...osmRoadLayers(latitude));
      roadsInserted = true;
    }
    layers.push(layer);
    if (layer.type === 'background') {
      layers.push({ id: SATELLITE_LAYER, type: 'raster', source: SATELLITE_SOURCE, layout: { visibility: 'none' } });
    }
  }
  if (!roadsInserted) layers.push(...osmRoadLayers(latitude));

  const style: StyleSpecification = {
    ...base,
    sources: {
      ...base.sources,
      [SATELLITE_SOURCE]: {
        type: 'raster',
        tiles: SATELLITE_PROVIDER.tiles,
        tileSize: SATELLITE_PROVIDER.tileSize,
        maxzoom: SATELLITE_PROVIDER.maxzoom,
        attribution: SATELLITE_PROVIDER.attribution,
      },
    },
    layers,
  };

  const special = new Set([SATELLITE_LAYER, ...osmRoadLayers(0).map((l) => l.id)]);
  const labelLayerIds = layers.filter((l) => l.type === 'symbol').map((l) => l.id);
  const streetLayerIds = layers.filter((l) => l.type !== 'symbol' && !special.has(l.id)).map((l) => l.id);
  return { style, streetLayerIds, labelLayerIds };
}
