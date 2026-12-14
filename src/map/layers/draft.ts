import type { LayerSpecification, Map as MlMap } from 'maplibre-gl';
import { roadCentreline } from '../../core/geometry/curve';
import type { LngLat, RoadProperties } from '../../core/types';
import { metricLineWidth } from '../scale';
import { emptyFC } from './customRoads';

/** The road currently being drawn, previewed at true width. */
export const DRAFT_SOURCE = 'rd-draft';
export const DRAFT_LINE = 'rd-draft-line';
export const DRAFT_OUTLINE = 'rd-draft-outline';
export const DRAFT_POINTS = 'rd-draft-points';

export function draftSource(map: MlMap): void {
  map.addSource(DRAFT_SOURCE, { type: 'geojson', data: emptyFC() });
}

export function draftLayers(latitude: number): LayerSpecification[] {
  return [
    {
      id: DRAFT_LINE, type: 'line', source: DRAFT_SOURCE,
      filter: ['==', ['geometry-type'], 'LineString'],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ['get', 'colour'], 'line-opacity': 0.55, 'line-width': metricLineWidth(['get', 'width'], latitude, 2) },
    },
    {
      id: DRAFT_OUTLINE, type: 'line', source: DRAFT_SOURCE,
      filter: ['==', ['geometry-type'], 'LineString'],
      paint: { 'line-color': '#0f172a', 'line-width': 1.5, 'line-dasharray': [3, 2] },
    },
    {
      id: DRAFT_POINTS, type: 'circle', source: DRAFT_SOURCE,
      filter: ['==', ['geometry-type'], 'Point'],
      paint: { 'circle-radius': 4.5, 'circle-color': '#facc15', 'circle-stroke-color': '#0f172a', 'circle-stroke-width': 1.5 },
    },
  ];
}

export function updateDraftScale(map: MlMap, latitude: number): void {
  map.setPaintProperty(DRAFT_LINE, 'line-width', metricLineWidth(['get', 'width'], latitude, 2));
}

export function draftFeatures(points: LngLat[], hover: LngLat | null, props: RoadProperties): GeoJSON.FeatureCollection {
  const pts = hover ? [...points, hover] : points;
  const features: GeoJSON.Feature[] = points.map((p) => ({
    type: 'Feature', geometry: { type: 'Point', coordinates: p }, properties: {},
  }));
  if (pts.length >= 2) {
    features.unshift({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: roadCentreline(pts, props.curved) },
      properties: { width: props.width, colour: props.colour },
    });
  }
  return { type: 'FeatureCollection', features };
}
