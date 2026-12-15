import type { LayerSpecification, Map as MlMap } from 'maplibre-gl';
import { metricLineWidth } from '../scale';

/**
 * Editing overlay drawn above everything: control-point handles, junction
 * handles, the road being drawn, removal previews and the brush.
 *
 * Feature `role`: vertex | midpoint | junction | snap | draft-line | draft-point
 *                 | remove-line | brush | hover-line
 */
export const OVERLAY_SOURCE = 'rd-overlay';
export const OVERLAY_HANDLE_LAYERS = ['rd-overlay-junction', 'rd-overlay-vertex', 'rd-overlay-midpoint'];

export function overlayLayers(latitude: number): LayerSpecification[] {
  const role = (r: string | string[]) =>
    (Array.isArray(r) ? ['match', ['get', 'role'], r, true, false] : ['==', ['get', 'role'], r]) as never;
  return [
    {
      id: 'rd-overlay-brush', type: 'fill', source: OVERLAY_SOURCE, filter: role('brush'),
      paint: { 'fill-color': '#ef4444', 'fill-opacity': 0.18, 'fill-outline-color': '#ef4444' },
    },
    {
      id: 'rd-overlay-wide', type: 'line', source: OVERLAY_SOURCE, filter: role(['draft-line', 'remove-line', 'hover-line']),
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['match', ['get', 'role'], 'remove-line', '#ef4444', 'hover-line', '#22d3ee', ['coalesce', ['get', 'colour'], '#facc15']],
        'line-opacity': ['match', ['get', 'role'], 'draft-line', 0.6, 0.55],
        'line-width': metricLineWidth(['coalesce', ['get', 'width'], 6], latitude, 3),
      },
    },
    {
      id: 'rd-overlay-centre', type: 'line', source: OVERLAY_SOURCE, filter: role(['draft-line', 'remove-line']),
      paint: { 'line-color': '#0f172a', 'line-width': 1.25, 'line-dasharray': [3, 2] },
    },
    {
      id: 'rd-overlay-midpoint', type: 'circle', source: OVERLAY_SOURCE, filter: role('midpoint'),
      paint: { 'circle-radius': 3.5, 'circle-color': '#0891b2', 'circle-opacity': 0.8, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1 },
    },
    {
      id: 'rd-overlay-vertex', type: 'circle', source: OVERLAY_SOURCE, filter: role(['vertex', 'draft-point']),
      paint: {
        'circle-radius': 5, 'circle-color': ['match', ['get', 'role'], 'draft-point', '#facc15', '#ffffff'],
        'circle-stroke-color': '#0e7490', 'circle-stroke-width': 2,
      },
    },
    {
      id: 'rd-overlay-junction', type: 'circle', source: OVERLAY_SOURCE, filter: role('junction'), minzoom: 13,
      paint: {
        'circle-radius': ['case', ['get', 'selected'], 8, 6], 'circle-color': ['case', ['get', 'selected'], '#22d3ee', '#0f172a'],
        'circle-opacity': 0.85, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2,
      },
    },
    {
      id: 'rd-overlay-snap', type: 'circle', source: OVERLAY_SOURCE, filter: role('snap'),
      paint: { 'circle-radius': 7, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': '#22c55e', 'circle-stroke-width': 2.5 },
    },
  ];
}

export function updateOverlayScale(map: MlMap, latitude: number): void {
  map.setPaintProperty('rd-overlay-wide', 'line-width', metricLineWidth(['coalesce', ['get', 'width'], 6], latitude, 3));
}

/** A circle polygon of radius r metres around a point (for the brush). */
export function circlePolygon(center: [number, number], r: number, steps = 48): GeoJSON.Polygon {
  const lat = (center[1] * Math.PI) / 180;
  const dLat = r / 111320;
  const dLng = r / (111320 * Math.cos(lat));
  const ring: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    ring.push([center[0] + dLng * Math.cos(a), center[1] + dLat * Math.sin(a)]);
  }
  return { type: 'Polygon', coordinates: [ring] };
}
