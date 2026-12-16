import type { LayerSpecification, StyleSpecification } from 'maplibre-gl';
import { OSM_VECTOR_STYLE_URL, SATELLITE_PROVIDER } from '../config/mapProviders';
import { BAND_SOURCE, JUNCTION_SOURCE, LABEL_SOURCE, MARKING_SOURCE, NETWORK_SOURCE, SELECTION_SOURCE, roadStackLayers, visibleAtZoom, atDataZoom } from './layers/network';
import { PLATE_ICON, PLATE_TEXT_COLOUR } from './plateImages';

/** Base-map layer drawing road-number shields outside the US. */
const SHIELD_LAYER = 'highway-shield-non-us';

/**
 * Road numbers as UK sign plates (white on blue, yellow on green, black on
 * white) instead of the base style's generic white shields.
 */
function asUkPlates(layer: LayerSpecification): LayerSpecification {
  if (layer.type !== 'symbol') return layer;
  const f = (layer as { filter?: unknown }).filter;
  // Rights-of-way codes on footpaths and tracks are not road numbers.
  const roadsOnly = ['!', ['match', ['get', 'class'], ['path', 'track', 'service', 'bridleway', 'footway', 'cycleway', 'steps', 'pedestrian'], true, false]];
  return {
    ...layer,
    filter: (f ? ['all', f, roadsOnly] : roadsOnly) as never,
    layout: {
      ...layer.layout,
      'icon-image': PLATE_ICON,
      'icon-text-fit': 'both',
      'icon-text-fit-padding': [1, 2, 1, 2],
      'text-font': ['Noto Sans Bold'],
      'text-size': 10,
      'text-letter-spacing': 0.04,
    },
    paint: { ...layer.paint, 'text-color': PLATE_TEXT_COLOUR },
  };
}

/**
 * Designed roads are labelled more sparsely than the tiles would be: one
 * GeoJSON line per road would otherwise repeat its number every 200 px.
 */
function sparser(layer: LayerSpecification): LayerSpecification {
  if (layer.type !== 'symbol') return layer;
  const isShield = layer.id.includes('shield');
  return { ...layer, layout: { ...layer.layout, 'symbol-spacing': isShield ? 520 : 420 } };
}

/**
 * Designed-road layers only show roads from the zoom real roads of their class
 * appear; stand-ins for edited real roads only at their own data zoom.
 */
function byClassZoom(layer: LayerSpecification): LayerSpecification {
  if (layer.type !== 'symbol') return layer;
  const f = (layer as { filter?: unknown }).filter;
  // Taper steps (where a road blends into the next) are tiny pieces: no arrows or labels on them.
  const extra = [visibleAtZoom, atDataZoom, ['!', ['has', 'taper']]];
  return { ...layer, filter: (f ? ['all', f, ...extra] : ['all', ...extra]) } as LayerSpecification;
}

export const SATELLITE_SOURCE = 'satellite';
export const SATELLITE_LAYER = 'satellite-imagery';

export interface ComposedStyle {
  style: StyleSpecification;
  /** Base map layers (land use, water, buildings…) shown only on the street map. */
  streetLayerIds: string[];
  /** Label/icon layers, shown on either basemap when labels are enabled. */
  labelLayerIds: string[];
  /** Base-map layers drawing real road features (labels, arrows) that must honour hidden OSM ids. */
  osmFeatureLayers: { id: string; sourceLayer: 'transportation' | 'transportation_name'; filter: LayerSpecification extends { filter?: infer F } ? F : never }[];
}

const emptyFC = (): GeoJSON.FeatureCollection => ({ type: 'FeatureCollection', features: [] });

/**
 * One style containing both basemaps, so switching between streets and
 * satellite only toggles visibility.
 *
 *   background → satellite → OSM base layers → buildings → ROAD STACK (real +
 *   designed, by level) → labels (real + designed, same layer definitions)
 */
export async function composeStyle(latitude: number): Promise<ComposedStyle> {
  const res = await fetch(OSM_VECTOR_STYLE_URL);
  if (!res.ok) throw new Error(`Map style request failed (${res.status})`);
  const base = (await res.json()) as StyleSpecification;

  // Fixed-pixel road layers are replaced by the true-scale road stack. Rail,
  // paths and road-area fills are kept.
  const isReplacedRoadLayer = (l: LayerSpecification) =>
    l.type === 'line' && 'source-layer' in l && l['source-layer'] === 'transportation' && !/rail|path_pedestrian/.test(l.id);
  const isRoadFeatureLayer = (l: LayerSpecification) =>
    'source-layer' in l && (l['source-layer'] === 'transportation_name' || (l['source-layer'] === 'transportation' && l.type === 'symbol'));

  const layers: LayerSpecification[] = [];
  const osmFeatureLayers: ComposedStyle['osmFeatureLayers'] = [];
  let stackInserted = false;
  for (const original of base.layers) {
    if (isReplacedRoadLayer(original)) continue;
    const layer = original.id === SHIELD_LAYER ? asUkPlates(original) : original;
    if (!stackInserted && layer.type === 'symbol') {
      layers.push(...roadStackLayers(latitude));
      stackInserted = true;
    }
    if (isRoadFeatureLayer(layer)) {
      // Designed roads use an exact copy of each real road label/shield/arrow
      // layer, so their names and numbers look identical to real ones.
      const { 'source-layer': _sl, ...rest } = layer as LayerSpecification & { 'source-layer': string };
      const sourceForClone = layer.type === 'symbol' && (layer as { 'source-layer': string })['source-layer'] === 'transportation'
        ? NETWORK_SOURCE : LABEL_SOURCE;
      const clone = { ...(rest as LayerSpecification), id: `rd-${layer.id}`, source: sourceForClone } as LayerSpecification;
      layers.push(byClassZoom(sourceForClone === LABEL_SOURCE ? sparser(clone) : clone));
      osmFeatureLayers.push({
        id: layer.id,
        sourceLayer: (layer as { 'source-layer': string })['source-layer'] as 'transportation' | 'transportation_name',
        filter: (layer as { filter?: never }).filter as never,
      });
    }
    layers.push(layer);
    if (layer.type === 'background') {
      layers.push({ id: SATELLITE_LAYER, type: 'raster', source: SATELLITE_SOURCE, layout: { visibility: 'none' } });
    }
  }
  if (!stackInserted) layers.push(...roadStackLayers(latitude));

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
      [NETWORK_SOURCE]: { type: 'geojson', data: emptyFC(), tolerance: 0.2 },
      [SELECTION_SOURCE]: { type: 'geojson', data: emptyFC(), tolerance: 0.2 },
      [JUNCTION_SOURCE]: { type: 'geojson', data: emptyFC(), tolerance: 0.1 },
      // (Fine detail: kept exact down to centimetres when zoomed right in.)
      [MARKING_SOURCE]: { type: 'geojson', data: emptyFC(), tolerance: 0.05, maxzoom: 20 },
      [BAND_SOURCE]: { type: 'geojson', data: emptyFC(), tolerance: 0.05, maxzoom: 20 },
      [LABEL_SOURCE]: { type: 'geojson', data: emptyFC() },
    },
    layers,
  };

  const stackIds = new Set(roadStackLayers(0).map((l) => l.id));
  const labelLayerIds = layers.filter((l) => l.type === 'symbol').map((l) => l.id);
  const streetLayerIds = layers
    .filter((l) => l.type !== 'symbol' && l.id !== SATELLITE_LAYER && !stackIds.has(l.id))
    .map((l) => l.id);
  return { style, streetLayerIds, labelLayerIds, osmFeatureLayers };
}
