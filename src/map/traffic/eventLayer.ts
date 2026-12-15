/**
 * Traffic event markers: a numbered dot for every event, coloured by its
 * state, above everything else on the map. A GeoJSON layer of its own; it
 * never touches the road layers or the design.
 */
import type { GeoJSONSource, Map as MlMap, MapGeoJSONFeature } from 'maplibre-gl';
import { OSM_VECTOR_SOURCE_ID } from '../../config/mapProviders';
import type { LngLat, Road } from '../../core/types';
import type { TrafficEventDef, TrafficEventStatus } from '../../sim/events/types';

export const EVENT_SOURCE = 'rd-events';
const LAYERS = ['rd-events-route', 'rd-events-halo', 'rd-events-dot', 'rd-events-number'] as const;

export const EVENT_COLOURS = { active: '#d93025', paused: '#8a8f98', waiting: '#5f6670', done: '#2e7d32', scenario: '#9c33db' } as const;

export function addEventLayers(map: MlMap): void {
  if (map.getSource(EVENT_SOURCE)) return;
  map.addSource(EVENT_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  // A scenario's route, from its start to its destination.
  map.addLayer({
    id: 'rd-events-route', type: 'line', source: EVENT_SOURCE, filter: ['==', ['geometry-type'], 'LineString'],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['get', 'colour'], 'line-width': 4, 'line-opacity': 0.55, 'line-dasharray': [1.5, 1.2] },
  });
  map.addLayer({
    id: 'rd-events-halo', type: 'circle', source: EVENT_SOURCE, filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': 15, 'circle-color': ['get', 'colour'], 'circle-opacity': ['case', ['==', ['get', 'state'], 'active'], 0.25, 0] },
  });
  map.addLayer({
    id: 'rd-events-dot', type: 'circle', source: EVENT_SOURCE, filter: ['==', ['geometry-type'], 'Point'],
    paint: { 'circle-radius': 10, 'circle-color': ['get', 'colour'], 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 },
  });
  map.addLayer({
    id: 'rd-events-number', type: 'symbol', source: EVENT_SOURCE, filter: ['==', ['geometry-type'], 'Point'],
    layout: { 'text-field': ['get', 'label'], 'text-font': ['Noto Sans Bold'], 'text-size': 11, 'text-allow-overlap': true, 'text-ignore-placement': true },
    paint: { 'text-color': '#ffffff' },
  });
}

export function removeEventLayers(map: MlMap): void {
  for (const id of [...LAYERS].reverse()) if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource(EVENT_SOURCE)) map.removeSource(EVENT_SOURCE);
}

export function markerColour(st: TrafficEventStatus | undefined, def: TrafficEventDef): string {
  if (st?.state === 'done') return EVENT_COLOURS.done;
  if (def.paused || st?.state === 'paused') return EVENT_COLOURS.paused;
  if (!st || st.state !== 'active') return EVENT_COLOURS.waiting;
  return def.type === 'scenario' ? EVENT_COLOURS.scenario : EVENT_COLOURS.active;
}

/**
 * A numbered dot for every event (a pursuit's follows the chase); a
 * scenario also has a "B" dot at its destination and its route drawn
 * between them; `pending` is a scenario's start while its destination is
 * still to be clicked.
 */
export function setEventMarkers(map: MlMap, defs: TrafficEventDef[], status: Record<string, TrafficEventStatus>, pending?: LngLat): void {
  const features: GeoJSON.Feature[] = [];
  for (const d of defs) {
    const st = status[d.id];
    const props = { id: d.id, number: d.number, state: d.paused ? 'paused' : st?.state ?? 'waiting', colour: markerColour(st, d) };
    if (d.scenario && st?.route && st.route.length > 1) features.push({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: st.route } });
    features.push({ type: 'Feature', id: d.number, properties: { ...props, label: String(d.number) }, geometry: { type: 'Point', coordinates: st?.at ?? d.at } });
    if (d.scenario) features.push({ type: 'Feature', properties: { ...props, label: 'B', role: 'destination' }, geometry: { type: 'Point', coordinates: d.scenario.to } });
  }
  if (pending) features.push({ type: 'Feature', properties: { state: 'active', colour: EVENT_COLOURS.scenario, label: 'A', role: 'start' }, geometry: { type: 'Point', coordinates: pending } });
  map.getSource<GeoJSONSource>(EVENT_SOURCE)?.setData({ type: 'FeatureCollection', features });
}

/** The road under a point, as the map names it ("M6", "A5127 Gravelly Hill"), for the Events panel. */
export function roadNameAt(map: MlMap, point: { x: number; y: number }, roads: Road[]): string {
  const box: [[number, number], [number, number]] = [[point.x - 8, point.y - 8], [point.x + 8, point.y + 8]];
  const feats: MapGeoJSONFeature[] = map.queryRenderedFeatures(box).filter((f) => f.layer.type === 'line');
  // A designed road: its number and name.
  const custom = feats.find((f) => f.properties?.kind === 'custom');
  if (custom) {
    const r = roads.find((x) => x.id === custom.properties.id);
    const label = [r?.properties.ref, r?.properties.name].filter(Boolean).join(' ');
    if (label) return label;
  }
  // A real road: the nearest named line of the road-name tiles.
  const at = map.unproject([point.x, point.y]);
  const kx = Math.cos((at.lat * Math.PI) / 180);
  let best = '', bestD = 40 / 111320;
  for (const f of map.querySourceFeatures(OSM_VECTOR_SOURCE_ID, { sourceLayer: 'transportation_name' })) {
    const p = f.properties ?? {};
    const label = [String(p.ref ?? '').trim(), String(p.name ?? '').trim()].filter(Boolean).join(' ');
    if (!label) continue;
    const lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [];
    for (const line of lines) {
      for (let i = 1; i < line.length; i++) {
        const d = segDist([(at.lng - line[i - 1][0]) * kx, at.lat - line[i - 1][1]], [(line[i][0] - line[i - 1][0]) * kx, line[i][1] - line[i - 1][1]]);
        if (d < bestD) { bestD = d; best = label; }
      }
    }
  }
  if (best) return best;
  const road = feats.find((f) => f.sourceLayer === 'transportation' || /^(osm|rd)-(ground|bridge|tunnel)-fill$/.test(f.layer.id));
  const cls = String(road?.properties?.class ?? '');
  return cls === 'motorway' ? 'Motorway' : cls ? `${cls[0].toUpperCase()}${cls.slice(1)} road` : 'Road';
}

/** Distance from the origin-relative point p to the segment from the origin along v. */
function segDist(p: [number, number], v: [number, number]): number {
  const len2 = v[0] * v[0] + v[1] * v[1];
  const t = len2 > 0 ? Math.max(0, Math.min(1, (p[0] * v[0] + p[1] * v[1]) / len2)) : 0;
  return Math.hypot(p[0] - v[0] * t, p[1] - v[1] * t);
}
