import type { ExpressionSpecification, LayerSpecification, Map as MlMap } from 'maplibre-gl';
import { roadCentreline } from '../../core/geometry/curve';
import type { Road } from '../../core/types';
import { metricLineWidth } from '../scale';

/** Custom (user-designed) roads. Kept in their own sources, never mixed with OSM data. */
export const ROADS_SOURCE = 'rd-roads';
export const VERTICES_SOURCE = 'rd-vertices';

export const ROAD_HALO = 'rd-roads-selection';
export const ROAD_CASING = 'rd-roads-casing';
export const ROAD_FILL = 'rd-roads-fill';
export const ROAD_MEDIAN = 'rd-roads-median';
export const ROAD_CENTRE = 'rd-roads-centreline';
export const ROAD_LABEL = 'rd-roads-label';
export const ROAD_VERTICES = 'rd-roads-vertices';

/** Layers used for hit-testing custom roads. */
export const ROAD_HIT_LAYERS = [ROAD_FILL, ROAD_CASING];

const W: ExpressionSpecification = ['get', 'width'];
const MEDIAN: ExpressionSpecification = ['get', 'medianWidth'];
const MARKING_M = 0.15;

export function customRoadSources(map: MlMap): void {
  map.addSource(ROADS_SOURCE, { type: 'geojson', data: emptyFC(), promoteId: 'id' });
  map.addSource(VERTICES_SOURCE, { type: 'geojson', data: emptyFC() });
}

export function customRoadLayers(latitude: number): LayerSpecification[] {
  return [
    {
      id: ROAD_HALO, type: 'line', source: ROADS_SOURCE,
      filter: ['==', ['get', 'selected'], true],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#22d3ee', 'line-opacity': 0.55, 'line-width': metricLineWidth(W, latitude, 2, 10) },
    },
    {
      id: ROAD_CASING, type: 'line', source: ROADS_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#15191e', 'line-width': 1.5, 'line-gap-width': metricLineWidth(W, latitude, 2) },
    },
    {
      id: ROAD_FILL, type: 'line', source: ROADS_SOURCE,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'colour'], 'line-width': metricLineWidth(W, latitude, 2) },
    },
    {
      // Central reserve of divided roads, drawn at its real width.
      id: ROAD_MEDIAN, type: 'line', source: ROADS_SOURCE,
      filter: ['>', ['get', 'medianWidth'], 0],
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: { 'line-color': '#55683f', 'line-width': metricLineWidth(MEDIAN, latitude, 0.75) },
      minzoom: 13,
    },
    {
      // Dashed centre line on undivided two-way roads (lane markings proper come in phase 3).
      id: ROAD_CENTRE, type: 'line', source: ROADS_SOURCE,
      filter: ['all', ['==', ['get', 'medianWidth'], 0], ['>=', ['get', 'lanes'], 2]],
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-opacity': 0.9, 'line-dasharray': [4, 6], 'line-width': metricLineWidth(MARKING_M, latitude, 0.75) },
      minzoom: 15,
    },
    {
      id: ROAD_LABEL, type: 'symbol', source: ROADS_SOURCE,
      layout: {
        'symbol-placement': 'line',
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Regular'],
        'text-size': 12,
        'text-max-angle': 30,
      },
      paint: { 'text-color': '#0f172a', 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 },
      minzoom: 14,
    },
    {
      id: ROAD_VERTICES, type: 'circle', source: VERTICES_SOURCE,
      paint: {
        'circle-radius': 4.5,
        'circle-color': '#ffffff',
        'circle-stroke-color': '#0891b2',
        'circle-stroke-width': 2,
      },
    },
  ];
}

export function updateCustomRoadScale(map: MlMap, latitude: number): void {
  map.setPaintProperty(ROAD_HALO, 'line-width', metricLineWidth(W, latitude, 2, 10));
  map.setPaintProperty(ROAD_CASING, 'line-gap-width', metricLineWidth(W, latitude, 2));
  map.setPaintProperty(ROAD_FILL, 'line-width', metricLineWidth(W, latitude, 2));
  map.setPaintProperty(ROAD_MEDIAN, 'line-width', metricLineWidth(MEDIAN, latitude, 0.75));
  map.setPaintProperty(ROAD_CENTRE, 'line-width', metricLineWidth(MARKING_M, latitude, 0.75));
}

/** Rendered centrelines as GeoJSON features for the map. */
export function roadsToFeatureCollection(roads: Road[], selectedId: string | null): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: roads.map((r) => ({
      type: 'Feature',
      id: r.id,
      geometry: { type: 'LineString', coordinates: roadCentreline(r.controlPoints, r.properties.curved) },
      properties: {
        id: r.id,
        name: r.properties.name,
        roadType: r.properties.roadType,
        width: r.properties.width,
        medianWidth: Math.min(r.properties.medianWidth, r.properties.width),
        lanes: r.properties.lanes,
        colour: r.properties.colour,
        selected: r.id === selectedId,
      },
    })),
  };
}

export function verticesToFeatureCollection(road: Road | null): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: (road?.controlPoints ?? []).map((p, i) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: p },
      properties: { index: i },
    })),
  };
}

export function emptyFC(): GeoJSON.FeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}
