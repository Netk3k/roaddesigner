import type { ExpressionSpecification, FilterSpecification, LayerSpecification, Map as MlMap } from 'maplibre-gl';
import { OSM_VECTOR_SOURCE_ID } from '../../config/mapProviders';
import { OSM_ROAD_CLASSES, OSM_ROAD_CLASS_WIDTHS, type OsmClassWidth } from '../../core/osmRoadClasses';
import type { Basemap } from '../../core/types';
import { metricLineWidth } from '../scale';

/**
 * Existing OpenStreetMap roads, rendered from the vector tiles at their
 * real-world width for each road class. These layers replace the base style's
 * fixed-pixel road layers so OSM roads and custom roads share one scale.
 */
export const OSM_ROAD_CASING = 'osm-roads-casing';
export const OSM_ROAD_FILL = 'osm-roads-fill';
export const OSM_ROAD_LAYER_IDS = [OSM_ROAD_CASING, OSM_ROAD_FILL];

function classMatch(pick: (w: OsmClassWidth) => number | string, fallback: number | string): ExpressionSpecification {
  const pairs: (string | number)[] = [];
  for (const cls of OSM_ROAD_CLASSES) pairs.push(cls, pick(OSM_ROAD_CLASS_WIDTHS[cls]));
  return ['match', ['get', 'class'], ...pairs, fallback] as unknown as ExpressionSpecification;
}

export const osmWidthMetres: ExpressionSpecification = [
  'case',
  ['==', ['coalesce', ['get', 'ramp'], 0], 1], classMatch((w) => w.ramp, 4),
  ['!=', ['coalesce', ['get', 'oneway'], 0], 0], classMatch((w) => w.oneWay, 4),
  classMatch((w) => w.twoWay, 4),
];

const osmMinPx = classMatch((w) => w.minPx, 0.5);

const filter: FilterSpecification = [
  'all',
  ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false],
  ['match', ['get', 'class'], OSM_ROAD_CLASSES, true, false],
];

const CASING_PX: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], 10, 0.5, 16, 1, 20, 1.5];

const sortKey: ExpressionSpecification = ['+', ['*', ['coalesce', ['get', 'layer'], 0], 100], classMatch((w) => w.rank, 0)];

const PALETTE: Record<Basemap, { fill: ExpressionSpecification; casing: ExpressionSpecification | string }> = {
  streets: {
    fill: ['match', ['get', 'class'],
      'motorway', '#f0a25a', 'trunk', '#f6c165', 'primary', '#fcd98a', 'secondary', '#fdf0a8',
      'track', '#efe6d4', '#ffffff'],
    casing: ['match', ['get', 'class'],
      'motorway', '#b8692b', 'trunk', '#c08a36', 'primary', '#bf9f55', 'secondary', '#b8ad78',
      '#b3aca1'],
  },
  satellite: {
    fill: ['match', ['get', 'class'],
      'motorway', '#ffa95c', 'trunk', '#ffc766', 'primary', '#ffe08a', 'secondary', '#fff3a6',
      '#ffffff'],
    casing: '#101418',
  },
};

export function osmRoadLayers(latitude: number): LayerSpecification[] {
  return [
    {
      id: OSM_ROAD_CASING,
      type: 'line',
      source: OSM_VECTOR_SOURCE_ID,
      'source-layer': 'transportation',
      filter,
      layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': sortKey },
      paint: {
        'line-color': PALETTE.streets.casing,
        // Outline only: a thin line either side of a gap equal to the road width.
        'line-width': CASING_PX,
        'line-gap-width': metricLineWidth(osmWidthMetres, latitude, osmMinPx),
      },
    },
    {
      id: OSM_ROAD_FILL,
      type: 'line',
      source: OSM_VECTOR_SOURCE_ID,
      'source-layer': 'transportation',
      filter,
      layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': sortKey },
      paint: {
        'line-color': PALETTE.streets.fill,
        'line-width': metricLineWidth(osmWidthMetres, latitude, osmMinPx),
      },
    },
  ];
}

export function updateOsmRoadScale(map: MlMap, latitude: number): void {
  map.setPaintProperty(OSM_ROAD_CASING, 'line-gap-width', metricLineWidth(osmWidthMetres, latitude, osmMinPx));
  map.setPaintProperty(OSM_ROAD_FILL, 'line-width', metricLineWidth(osmWidthMetres, latitude, osmMinPx));
}

export function applyOsmRoadAppearance(map: MlMap, basemap: Basemap, visible: boolean, opacity: number): void {
  const p = PALETTE[basemap];
  const tunnelAware = (o: number): ExpressionSpecification => ['case', ['==', ['get', 'brunnel'], 'tunnel'], o * 0.4, o];
  const fillOpacity = basemap === 'satellite' ? opacity : 1;
  const casingOpacity = basemap === 'satellite' ? Math.min(1, opacity * 1.2) : 1;
  for (const id of OSM_ROAD_LAYER_IDS) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
  map.setPaintProperty(OSM_ROAD_FILL, 'line-color', p.fill);
  map.setPaintProperty(OSM_ROAD_CASING, 'line-color', p.casing);
  map.setPaintProperty(OSM_ROAD_FILL, 'line-opacity', tunnelAware(fillOpacity));
  map.setPaintProperty(OSM_ROAD_CASING, 'line-opacity', tunnelAware(casingOpacity));
}
