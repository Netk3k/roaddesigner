/**
 * Traffic density overlay: one coloured line per direction of every road in
 * the simulated area, Google Maps style (green → dark red). Lines follow the
 * links of the simulation graph, so they follow curves, junctions, slip roads
 * and roundabouts, and never change the road geometry underneath.
 *
 * Colours are MapLibre feature state (one small update per changed link), so
 * the line geometry is only sent once per network build.
 */
import type { ExpressionSpecification, GeoJSONSource, Map as MlMap } from 'maplibre-gl';
import { CONGESTION_COLOURS } from '../../sim/engine/density';
import type { DensityLineProps } from '../../sim/protocol';
import { DEFAULT_TRAFFIC_VIEW, lineOpacityStops, type TrafficView } from './visibility';

export const DENSITY_SOURCE = 'rd-traffic-density';
export const DENSITY_LAYER = 'rd-traffic-density';
export const DENSITY_CASING_LAYER = 'rd-traffic-density-casing';

const level: ExpressionSpecification = ['coalesce', ['feature-state', 'level'], 0];
/** Quiet minor roads are left uncoloured, as on Google Maps; congested ones show (unless all are wanted). */
const shown = (v: TrafficView): ExpressionSpecification | number =>
  v.minorRoads ? 1 : ['case', ['all', ['get', 'minor'], ['<', level, 1]], 0, 1];
/** Two-way roads: each direction's line sits to its own (left) side of the centre. */
const offset = (px: number): ExpressionSpecification => ['case', ['get', 'tw'], -px, 0];
const width = (extra: number): ExpressionSpecification => ['interpolate', ['exponential', 1.5], ['zoom'],
  10, 1.4 + extra, 13, 2.4 + extra, 15, 3.6 + extra, 17, 5 + extra];
/** Line opacity from the Traffic Visualisation settings (e.g. giving way to the vehicles as they fade in). */
function opacity(max: number, v: TrafficView): ExpressionSpecification {
  const stops = lineOpacityStops(v);
  const at = (a: number): ExpressionSpecification => ['*', max * a, shown(v)];
  if (stops.length === 1) return at(stops[0][1]);
  return ['interpolate', ['linear'], ['zoom'], ...stops.flatMap(([z, a]) => [z, at(a)])] as ExpressionSpecification;
}

/** Apply new Traffic Visualisation settings to the overlay. */
export function applyDensityView(map: MlMap, v: TrafficView): void {
  if (map.getLayer(DENSITY_CASING_LAYER)) map.setPaintProperty(DENSITY_CASING_LAYER, 'line-opacity', opacity(0.85, v));
  if (map.getLayer(DENSITY_LAYER)) map.setPaintProperty(DENSITY_LAYER, 'line-opacity', opacity(1, v));
}

export function addDensityLayers(map: MlMap, beforeId?: string, view: TrafficView = DEFAULT_TRAFFIC_VIEW): void {
  if (map.getSource(DENSITY_SOURCE)) return;
  map.addSource(DENSITY_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  // Each direction's line is already on its own side of the road in metres; the
  // pixel offset keeps the two apart when zoomed out and fades as they separate.
  const lineOffset: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], 10, offset(1.1), 13, offset(1.6), 15, offset(1.6), 16, offset(0.8), 17, offset(0)];
  map.addLayer({
    id: DENSITY_CASING_LAYER, type: 'line', source: DENSITY_SOURCE,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': width(1.6), 'line-offset': lineOffset, 'line-opacity': opacity(0.85, view) },
  }, beforeId);
  map.addLayer({
    id: DENSITY_LAYER, type: 'line', source: DENSITY_SOURCE,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['match', level, 1, CONGESTION_COLOURS[1], 2, CONGESTION_COLOURS[2], 3, CONGESTION_COLOURS[3], 4, CONGESTION_COLOURS[4], 5, CONGESTION_COLOURS[5], CONGESTION_COLOURS[0]],
      'line-width': width(0), 'line-offset': lineOffset, 'line-opacity': opacity(1, view),
    },
  }, beforeId);
}

export function removeDensityLayers(map: MlMap): void {
  for (const id of [DENSITY_LAYER, DENSITY_CASING_LAYER]) if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource(DENSITY_SOURCE)) map.removeSource(DENSITY_SOURCE);
}

/** Keeps the overlay in step with the worker: new lines per build, changed colours per update. */
export class DensityOverlay {
  private shown: Uint8Array | null = null;
  private pending: Uint8Array | null = null;
  /** Levels that arrived while the lines were hidden: applied once they show. */
  private held: Uint8Array | null = null;

  /** `visible`: whether the lines can be seen now (each colour change redraws the map). */
  constructor(private map: MlMap, private visible: () => boolean = () => true) {}

  /** The lines may have come into view: catch their colours up. */
  refresh(): void {
    if (this.held && this.visible()) { const l = this.held; this.held = null; this.setLevels(l); }
  }

  setLines(lines: GeoJSON.FeatureCollection<GeoJSON.LineString, DensityLineProps>): void {
    const src = this.map.getSource(DENSITY_SOURCE) as GeoJSONSource | undefined;
    if (!src) return;
    this.map.removeFeatureState({ source: DENSITY_SOURCE });
    src.setData(lines);
    this.shown = new Uint8Array(lines.features.length);
    this.held = null;
    // Colours that arrived before the lines are applied now.
    if (this.pending && this.pending.length === this.shown.length) this.setLevels(this.pending);
    this.pending = null;
  }

  setLevels(levels: Uint8Array): void {
    if (!this.shown || this.shown.length !== levels.length) { this.pending = levels; return; }
    if (!this.visible()) { this.held = levels; return; }
    this.held = null;
    for (let i = 0; i < levels.length; i++) {
      if (levels[i] === this.shown[i]) continue;
      this.shown[i] = levels[i];
      this.map.setFeatureState({ source: DENSITY_SOURCE, id: i }, { level: levels[i] });
    }
  }

  /** Latest level of a link (for tests and inspection; shown as soon as the lines are). */
  levelOf(link: number): number { return (this.held ?? this.shown)?.[link] ?? 0; }
}
