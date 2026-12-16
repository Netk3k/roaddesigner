import type {
  ExpressionSpecification, FilterSpecification, LayerSpecification, Map as MlMap,
} from 'maplibre-gl';
import { OSM_VECTOR_SOURCE_ID } from '../../config/mapProviders';
import { DEFAULT_ROAD_CASING, DEFAULT_ROAD_FILL, OSM_ROAD_CLASSES, OSM_ROAD_CLASS_WIDTHS, ROAD_CLASS_CASING, ROAD_CLASS_FILL, type OsmClassWidth } from '../../core/osmRoadClasses';
import type { Basemap } from '../../core/types';
import { metricLineWidth } from '../scale';
import { OSM_MARKING_LAYERS, OSM_MARKING_MIN_ZOOM, osmMarkingFilters, osmMarkingLayers, osmMarkingScale } from './osmMarkings';

/**
 * The road network rendering stack. Real roads (vector tiles) and designed
 * roads (GeoJSON) are interleaved level by level so they join seamlessly:
 *
 *   tunnels → ground [casings → kerbs → junction areas → surfaces → islands]
 *   → bridges → selection
 *
 * Every width is metric (see scale.ts), so all roads are true to scale.
 */
export const NETWORK_SOURCE = 'rd-network';
/** The selected road's lines only: selecting a road redraws this, not the whole network. */
export const SELECTION_SOURCE = 'rd-selection-lines';
export const JUNCTION_SOURCE = 'rd-junctions';
export const LABEL_SOURCE = 'rd-labels';
/** Lane markings of designed roads (Phase 5). */
export const MARKING_SOURCE = 'rd-markings';
export const markingLayerId = (level: 'ground' | 'bridge') => `rd-markings-${level}`;
export const MARKING_LAYERS = [markingLayerId('ground'), markingLayerId('bridge')];
/** Painted shapes of designed roads (lane arrows). */
export const markingAreaLayerId = (level: 'ground' | 'bridge') => `rd-marking-areas-${level}`;
export const MARKING_AREA_LAYERS = [markingAreaLayerId('ground'), markingAreaLayerId('bridge')];
/** Carriageway bands of designed roads (Phase 5): shoulders and strips, central reserve and barrier. */
export const BAND_SOURCE = 'rd-bands';
/** Under the road surfaces: the central reserve; its barrier; over the surface: shoulders and strips. */
export const bandLayerId = (level: 'ground' | 'bridge', part: 'under' | 'barrier' | 'over') => `rd-bands-${level}-${part}`;
export const BAND_LAYERS = (['ground', 'bridge'] as const).flatMap((l) => (['under', 'barrier', 'over'] as const).map((p) => bandLayerId(l, p)));

type Level = 'tunnel' | 'ground' | 'bridge';
const LEVELS: Level[] = ['tunnel', 'ground', 'bridge'];

// ---- shared expressions ----------------------------------------------------

function classMatch(pick: (w: OsmClassWidth) => number | string, fallback: number | string): ExpressionSpecification {
  const pairs: (string | number)[] = [];
  for (const cls of OSM_ROAD_CLASSES) pairs.push(cls, pick(OSM_ROAD_CLASS_WIDTHS[cls]));
  return ['match', ['get', 'class'], ...pairs, fallback] as unknown as ExpressionSpecification;
}

/** Real-world width (m) of an OSM road from its class, one-way and ramp attributes. */
export const osmWidthMetres: ExpressionSpecification = [
  'case',
  ['==', ['coalesce', ['get', 'ramp'], 0], 1], classMatch((w) => w.ramp, 4),
  ['!=', ['coalesce', ['get', 'oneway'], 0], 0], classMatch((w) => w.oneWay, 4),
  classMatch((w) => w.twoWay, 4),
];
const classMinPx = classMatch((w) => w.minPx, 0.5);
/**
 * Designed roads (and their junctions and labels) appear from the same zoom as
 * real roads of their class, so zooming out thins both out together.
 */
export const visibleAtZoom: ExpressionSpecification = ['>=', ['zoom'], classMatch((w) => w.minZoom, 12)];
const designWidth: ExpressionSpecification = ['get', 'width'];
// Same minimum on-screen width as real roads of the class, so designed roads thin out identically.
const designMinPx = classMinPx;

export const ROAD_FILL_COLOURS = ['match', ['get', 'class'],
  ...Object.entries(ROAD_CLASS_FILL).flat(), DEFAULT_ROAD_FILL] as unknown as ExpressionSpecification;

/** Designed-road fill: a blended colour where a road tapers into another class. */
const RD_MAP_FILL = ['coalesce', ['get', 'fill'], ROAD_FILL_COLOURS] as ExpressionSpecification;
const ROAD_CASING_COLOURS = ['match', ['get', 'class'],
  ...Object.entries(ROAD_CLASS_CASING).flat(), DEFAULT_ROAD_CASING] as unknown as ExpressionSpecification;
const RD_MAP_CASING = ['coalesce', ['get', 'casing'], ROAD_CASING_COLOURS] as ExpressionSpecification;
const BRIDGE_CASING_COLOURS: ExpressionSpecification = ['match', ['get', 'class'],
  'motorway', '#8c4c1a', 'trunk', '#93682a', 'primary', '#8e7840', '#7f7a70'];
const CASING_PX: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], 10, 0.5, 16, 1, 20, 1.5];
const BRIDGE_CASING_PX: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], 10, 0.8, 16, 2, 20, 3.5];

const sortKey: ExpressionSpecification = ['+', ['*', ['coalesce', ['get', 'layer'], 0], 100], classMatch((w) => w.rank, 0)];

const brunnelIs = (level: Level): ExpressionSpecification =>
  level === 'ground'
    ? ['!', ['match', ['coalesce', ['get', 'brunnel'], ''], ['bridge', 'tunnel'], true, false]]
    : ['==', ['coalesce', ['get', 'brunnel'], ''], level];

const osmBase: ExpressionSpecification = [
  'all',
  ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false],
  ['match', ['get', 'class'], OSM_ROAD_CLASSES, true, false],
];

// ---- layer ids ---------------------------------------------------------------

export const osmLayerId = (level: Level, part: 'casing' | 'fill') => `osm-${level}-${part}`;
export const rdLayerId = (level: Level, part: 'casing' | 'fill') => `rd-${level}-${part}`;
/** Tapers where a road blends into the next one: square-ended steps, so they join without beads. */
export const RD_TAPER_CASING = 'rd-taper-casing';
export const RD_TAPER_FILL = 'rd-taper-fill';
/** The end of a road where it runs onto another road: drawn beneath the roads, so it stops at that road's edge. */
export const RD_UNDER_FILL = 'rd-under-fill';
export const RD_GORE_FILL = 'rd-gore-fill';
export const RD_GORE_NOSE = 'rd-gore-nose';
/** Every layer drawn from the map data's roads (hidden ways are filtered out of each). */
export const OSM_TILE_ROAD_LAYERS = [...LEVELS.flatMap((l) => [osmLayerId(l, 'casing'), osmLayerId(l, 'fill')]), ...OSM_MARKING_LAYERS];
export const RD_FILL_LAYERS = [...LEVELS.map((l) => rdLayerId(l, 'fill')), RD_TAPER_FILL, RD_UNDER_FILL];
export const JUNCTION_FILL = 'rd-junction-fill';
export const JUNCTION_KERB = 'rd-junction-kerb';
export const JUNCTION_ISLAND = 'rd-junction-island';
export const JUNCTION_RING = 'rd-junction-ring';
export const JUNCTION_MEDIAN_GAP = 'rd-junction-median-gap';
export const JUNCTION_ISLAND_KERB = 'rd-junction-island-kerb';
export const JUNCTION_MARKINGS = 'rd-junction-giveway';
export const JUNCTION_STOP_LINES = 'rd-junction-stop';
/** Overhead roundabouts: the same parts drawn at bridge level. */
export const JUNCTION_RING_BRIDGE = 'rd-junction-ring-bridge';
export const JUNCTION_ISLAND_BRIDGE = 'rd-junction-island-bridge';
const onGround: ExpressionSpecification = ['!=', ['get', 'level'], 'bridge'];
const onBridge: ExpressionSpecification = ['==', ['get', 'level'], 'bridge'];
export const SELECTION_HALO = 'rd-selection';

/** Base filter for each tile road layer; hidden OSM way ids are added on top. */
export const OSM_LAYER_BASE_FILTERS: Record<string, FilterSpecification> = {
  ...Object.fromEntries(
    LEVELS.flatMap((l) => [
      [osmLayerId(l, 'casing'), ['all', osmBase, brunnelIs(l)] as FilterSpecification],
      [osmLayerId(l, 'fill'), ['all', osmBase, brunnelIs(l)] as FilterSpecification],
    ]),
  ),
  ...osmMarkingFilters((l) => ['all', osmBase, brunnelIs(l)] as FilterSpecification),
};

/**
 * Zoom of the tile data in use: the map data stops at z14 and is overzoomed
 * beyond. Filters are evaluated per tile at integer zoom, so this is exact.
 */
export const DATA_ZOOM: ExpressionSpecification = ['min', 14, ['floor', ['zoom']]];

/** Features tagged with a data zoom `dz` (stand-ins for edited real roads) show only at that zoom. */
export const atDataZoom: ExpressionSpecification = ['any', ['!', ['has', 'dz']], ['==', ['get', 'dz'], DATA_ZOOM]];

/** Hide tile features by id, separately for each data zoom (ids differ between zoom levels). */
export function withHiddenIdsByZoom(base: FilterSpecification | undefined, byZoom: Record<number, number[]>): FilterSpecification | undefined {
  const parts = Object.entries(byZoom)
    .filter(([, ids]) => ids.length)
    .map(([z, ids]) => ['all', ['==', DATA_ZOOM, Number(z)], ['in', ['id'], ['literal', ids]]]);
  if (!parts.length) return base;
  const hide = ['!', ['any', ...parts]];
  return (base ? ['all', base, hide] : hide) as FilterSpecification;
}

export function withHiddenIds(base: FilterSpecification | undefined, ids: number[]): FilterSpecification | undefined {
  if (!ids.length) return base;
  const hide = ['!', ['in', ['id'], ['literal', ids]]];
  return (base ? ['all', base, hide] : hide) as FilterSpecification;
}

// ---- layer builders -----------------------------------------------------------

/** Lane markings: true-scale white lines, faded in from zoom 16.5 (they are under a pixel wide before that). */
const MARKING_MIN_ZOOM = 16.5;
const markingWidth = (latitude: number) => metricLineWidth(['get', 'width'], latitude, 0.5);
function markingLayer(level: 'ground' | 'bridge', latitude: number): LayerSpecification {
  return {
    id: markingLayerId(level), type: 'line', source: MARKING_SOURCE, minzoom: MARKING_MIN_ZOOM,
    filter: ['all', ['==', ['get', 'level'], level], ['!', ['has', 'area']]],
    layout: { 'line-cap': 'butt', 'line-join': 'round' },
    paint: {
      'line-color': ['get', 'mapInk'],
      'line-opacity': ['interpolate', ['linear'], ['zoom'], MARKING_MIN_ZOOM, 0, 17.3, 0.95],
      'line-width': markingWidth(latitude),
    },
  };
}

function markingAreaLayer(level: 'ground' | 'bridge'): LayerSpecification {
  return {
    id: markingAreaLayerId(level), type: 'fill', source: MARKING_SOURCE, minzoom: MARKING_MIN_ZOOM,
    filter: ['all', ['==', ['get', 'level'], level], ['has', 'area']],
    paint: {
      'fill-color': ['get', 'mapInk'],
      'fill-opacity': ['interpolate', ['linear'], ['zoom'], MARKING_MIN_ZOOM, 0, 17.3, 0.95],
      'fill-antialias': true,
    },
  };
}

/** Bands fade in with the lane markings. */
const bandFade = (max: number | ExpressionSpecification): ExpressionSpecification => ['interpolate', ['linear'], ['zoom'], MARKING_MIN_ZOOM, 0, 17.3, max];
const BAND_COLOURS = {
  map: { grass: '#c9dfb0', paved: '#d6d3cc', barrier: '#7f858d', grassOpacity: 1 },
  satellite: { grass: '#5f7d45', paved: '#8d8c87', barrier: '#d2d5da', grassOpacity: 0.8 },
};
const bandFill = (c: typeof BAND_COLOURS.map): ExpressionSpecification => ['case', ['==', ['get', 'surface'], 'grass'], c.grass, c.paved];
const barrierWidth = (latitude: number) => metricLineWidth(0.6, latitude, 0.75);
const SHOULDER_SHADE = 0.1;

function bandLayers(level: 'ground' | 'bridge', part: 'under' | 'barrier' | 'over', latitude: number): LayerSpecification {
  const id = bandLayerId(level, part);
  const onLevel: ExpressionSpecification = ['==', ['get', 'level'], level];
  if (part === 'barrier') {
    return {
      id, type: 'line', source: BAND_SOURCE, minzoom: MARKING_MIN_ZOOM,
      filter: ['all', onLevel, ['==', ['get', 'band'], 'barrier']],
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: { 'line-color': BAND_COLOURS.map.barrier, 'line-width': barrierWidth(latitude), 'line-opacity': bandFade(1) },
    };
  }
  const bands = part === 'under' ? ['reserve'] : ['shoulder', 'strip'];
  return {
    id, type: 'fill', source: BAND_SOURCE, minzoom: MARKING_MIN_ZOOM,
    filter: ['all', onLevel, ['match', ['get', 'band'], bands, true, false]],
    paint: part === 'under'
      ? { 'fill-color': bandFill(BAND_COLOURS.map), 'fill-opacity': bandFade(1), 'fill-antialias': true }
      : { 'fill-color': '#000000', 'fill-opacity': bandFade(SHOULDER_SHADE), 'fill-antialias': false },
  };
}

export function roadStackLayers(latitude: number): LayerSpecification[] {
  const out: LayerSpecification[] = [];
  const osmW = metricLineWidth(osmWidthMetres, latitude, classMinPx);
  const rdW = metricLineWidth(designWidth, latitude, designMinPx);
  const lineLayout = { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': sortKey } as const;

  for (const level of LEVELS) {
    // Bridges and tunnels end square at their abutments / portals, like real map styles.
    const layout = level === 'ground' ? lineLayout : { ...lineLayout, 'line-cap': 'butt' as const };
    const casingPx = level === 'bridge' ? BRIDGE_CASING_PX : CASING_PX;
    const casingColour = level === 'bridge' ? BRIDGE_CASING_COLOURS : ROAD_CASING_COLOURS;
    const dash = level === 'tunnel' ? { 'line-dasharray': [3, 2] } : {};
    const rdBase: ExpressionSpecification = ['all', ['==', ['geometry-type'], 'LineString'], ['!', ['has', 'goreNose']], brunnelIs(level), visibleAtZoom, atDataZoom];
    const over: ExpressionSpecification = ['!', ['has', 'under']];
    const rdFilter: ExpressionSpecification = level === 'ground' ? ['all', rdBase, ['!', ['has', 'taper']], over] : rdBase;
    const taperFilter: ExpressionSpecification = ['all', rdBase, ['has', 'taper'], over];
    const taperLayout = { ...lineLayout, 'line-cap': 'butt' as const };

    if (level !== 'tunnel') out.push(bandLayers(level, 'under', latitude), bandLayers(level, 'barrier', latitude));
    out.push(
      {
        id: osmLayerId(level, 'casing'), type: 'line', source: OSM_VECTOR_SOURCE_ID, 'source-layer': 'transportation',
        filter: OSM_LAYER_BASE_FILTERS[osmLayerId(level, 'casing')], layout,
        paint: { 'line-color': casingColour, 'line-width': casingPx, 'line-gap-width': osmW, ...dash },
      },
      {
        // (Ends drawn beneath other roads keep their casing: it is under every fill.)
        id: rdLayerId(level, 'casing'), type: 'line', source: NETWORK_SOURCE, filter: level === 'ground' ? ['all', rdBase, ['!', ['has', 'taper']]] : rdBase, layout,
        paint: { 'line-color': casingColour, 'line-width': casingPx, 'line-gap-width': rdW, ...dash },
      },
    );
    if (level === 'ground') {
      out.push(
        {
          id: RD_TAPER_CASING, type: 'line', source: NETWORK_SOURCE, filter: taperFilter, layout: taperLayout,
          paint: { 'line-color': RD_MAP_CASING, 'line-width': casingPx, 'line-gap-width': rdW },
        },
        {
          id: JUNCTION_KERB, type: 'line', source: JUNCTION_SOURCE, filter: ['all', ['==', ['get', 'part'], 'kerb'], visibleAtZoom, onGround],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': ROAD_CASING_COLOURS, 'line-width': CASING_PX },
        },
        {
          id: JUNCTION_FILL, type: 'fill', source: JUNCTION_SOURCE, filter: ['all', ['==', ['get', 'part'], 'area'], visibleAtZoom],
          paint: { 'fill-color': ROAD_FILL_COLOURS, 'fill-antialias': true },
        },
        {
          id: RD_UNDER_FILL, type: 'line', source: NETWORK_SOURCE, filter: ['all', rdBase, ['has', 'under']], layout: taperLayout,
          paint: { 'line-color': RD_MAP_FILL, 'line-width': rdW },
        },
      );
    }
    out.push(
      {
        id: osmLayerId(level, 'fill'), type: 'line', source: OSM_VECTOR_SOURCE_ID, 'source-layer': 'transportation',
        filter: OSM_LAYER_BASE_FILTERS[osmLayerId(level, 'fill')], layout,
        paint: { 'line-color': ROAD_FILL_COLOURS, 'line-width': osmW },
      },
      // Real roads' lane markings, under the designed roads drawn over them.
      ...(level === 'tunnel' ? [] : osmMarkingLayers(level, latitude, OSM_LAYER_BASE_FILTERS)),
      {
        id: rdLayerId(level, 'fill'), type: 'line', source: NETWORK_SOURCE, filter: rdFilter, layout,
        paint: { 'line-color': RD_MAP_FILL, 'line-width': rdW },
      },
      ...(level === 'ground' ? [{
        id: RD_TAPER_FILL, type: 'line', source: NETWORK_SOURCE, filter: taperFilter, layout: taperLayout,
        paint: { 'line-color': RD_MAP_FILL, 'line-width': rdW },
      } satisfies LayerSpecification, {
        // Paved gores between slip roads and the roads they join (over both roads' casings).
        id: RD_GORE_FILL, type: 'fill', source: NETWORK_SOURCE, filter: ['has', 'gore'], minzoom: 14,
        paint: { 'fill-color': ROAD_FILL_COLOURS, 'fill-antialias': true },
      } satisfies LayerSpecification, {
        id: RD_GORE_NOSE, type: 'line', source: NETWORK_SOURCE, filter: ['has', 'goreNose'], minzoom: 14,
        layout: { 'line-cap': 'round' },
        paint: { 'line-color': ROAD_CASING_COLOURS, 'line-width': CASING_PX },
      } satisfies LayerSpecification] : []),
      ...(level === 'tunnel' ? [] : [bandLayers(level, 'over', latitude), markingLayer(level, latitude), markingAreaLayer(level)]),
    );
    if (level === 'ground') {
      out.push(
        {
          // Opens the central reserve of a dual carriageway where side roads cross it.
          id: JUNCTION_MEDIAN_GAP, type: 'line', source: JUNCTION_SOURCE, filter: ['==', ['get', 'part'], 'median-gap'], minzoom: 14,
          layout: { 'line-cap': 'butt', 'line-join': 'round' },
          paint: { 'line-color': ROAD_FILL_COLOURS, 'line-width': metricLineWidth(['get', 'medianWidth'], latitude, 0, 3) },
        },
        {
          // Roundabout circulatory carriageway: over the roads that run into it.
          id: JUNCTION_RING, type: 'fill', source: JUNCTION_SOURCE, filter: ['all', ['==', ['get', 'part'], 'ring'], visibleAtZoom, onGround],
          paint: { 'fill-color': ROAD_FILL_COLOURS, 'fill-antialias': true },
        },
        {
          id: JUNCTION_ISLAND, type: 'fill', source: JUNCTION_SOURCE, filter: ['all', ['==', ['get', 'part'], 'island'], visibleAtZoom, onGround],
          paint: { 'fill-color': ['case', ['get', 'painted'], '#ffffff', '#d8e8c8'] },
        },
        {
          id: JUNCTION_ISLAND_KERB, type: 'line', source: JUNCTION_SOURCE, filter: ['all', ['==', ['get', 'part'], 'island-kerb'], visibleAtZoom, onGround],
          paint: { 'line-color': '#9aa58c', 'line-width': CASING_PX },
        },
        ...(['giveway', 'stop'] as const).map((kind): LayerSpecification => ({
          id: kind === 'stop' ? JUNCTION_STOP_LINES : JUNCTION_MARKINGS, type: 'line', source: JUNCTION_SOURCE,
          filter: ['all', ['==', ['get', 'part'], 'marking'], ['==', ['get', 'kind'], kind], onGround], minzoom: 17,
          layout: { 'line-cap': 'butt' },
          paint: {
            'line-color': '#ffffff',
            'line-width': metricLineWidth(kind === 'stop' ? 0.3 : 0.2, latitude, 1),
            ...(kind === 'giveway' ? { 'line-dasharray': [2, 1.5] } : {}),
          },
        })),
      );
    }
    if (level === 'bridge') {
      // Overhead roundabouts: a bridge deck over everything at ground level.
      out.push(
        {
          id: 'rd-junction-kerb-bridge', type: 'line', source: JUNCTION_SOURCE, filter: ['all', ['==', ['get', 'part'], 'kerb'], visibleAtZoom, onBridge],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': BRIDGE_CASING_COLOURS, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.6, 16, 4, 20, 7] },
        },
        {
          id: JUNCTION_RING_BRIDGE, type: 'fill', source: JUNCTION_SOURCE, filter: ['all', ['==', ['get', 'part'], 'ring'], visibleAtZoom, onBridge],
          paint: { 'fill-color': ROAD_FILL_COLOURS, 'fill-antialias': true },
        },
        {
          id: JUNCTION_ISLAND_BRIDGE, type: 'fill', source: JUNCTION_SOURCE, filter: ['all', ['==', ['get', 'part'], 'island'], visibleAtZoom, onBridge],
          paint: { 'fill-color': ['case', ['get', 'painted'], '#ffffff', '#d8e8c8'] },
        },
        {
          id: 'rd-junction-island-kerb-bridge', type: 'line', source: JUNCTION_SOURCE, filter: ['all', ['==', ['get', 'part'], 'island-kerb'], visibleAtZoom, onBridge],
          paint: { 'line-color': BRIDGE_CASING_COLOURS, 'line-width': BRIDGE_CASING_PX },
        },
        {
          id: 'rd-junction-giveway-bridge', type: 'line', source: JUNCTION_SOURCE,
          filter: ['all', ['==', ['get', 'part'], 'marking'], ['==', ['get', 'kind'], 'giveway'], onBridge], minzoom: 17,
          layout: { 'line-cap': 'butt' },
          paint: { 'line-color': '#ffffff', 'line-width': metricLineWidth(0.2, latitude, 1), 'line-dasharray': [2, 1.5] },
        },
      );
    }
  }
  out.push({
    id: SELECTION_HALO, type: 'line', source: SELECTION_SOURCE,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#22d3ee', 'line-opacity': 0.45, 'line-width': metricLineWidth(designWidth, latitude, 2, 8) },
  });
  return out;
}

/** Re-scale every metric width after the map latitude changes. */
export function updateNetworkScale(map: MlMap, latitude: number): void {
  const osmW = metricLineWidth(osmWidthMetres, latitude, classMinPx);
  const rdW = metricLineWidth(designWidth, latitude, designMinPx);
  for (const level of LEVELS) {
    map.setPaintProperty(osmLayerId(level, 'casing'), 'line-gap-width', osmW);
    map.setPaintProperty(osmLayerId(level, 'fill'), 'line-width', osmW);
    map.setPaintProperty(rdLayerId(level, 'casing'), 'line-gap-width', rdW);
    map.setPaintProperty(rdLayerId(level, 'fill'), 'line-width', rdW);
  }
  for (const id of MARKING_LAYERS) map.setPaintProperty(id, 'line-width', markingWidth(latitude));
  for (const [id, s] of Object.entries(osmMarkingScale(latitude))) {
    map.setPaintProperty(id, 'line-width', s.width);
    map.setPaintProperty(id, 'line-offset', s.offset);
  }
  for (const l of ['ground', 'bridge'] as const) map.setPaintProperty(bandLayerId(l, 'barrier'), 'line-width', barrierWidth(latitude));
  map.setPaintProperty(RD_TAPER_CASING, 'line-gap-width', rdW);
  map.setPaintProperty(RD_TAPER_FILL, 'line-width', rdW);
  map.setPaintProperty(RD_UNDER_FILL, 'line-width', rdW);
  map.setPaintProperty(JUNCTION_MARKINGS, 'line-width', metricLineWidth(0.2, latitude, 1));
  map.setPaintProperty(JUNCTION_MEDIAN_GAP, 'line-width', metricLineWidth(['get', 'medianWidth'], latitude, 0, 3));
  map.setPaintProperty(JUNCTION_STOP_LINES, 'line-width', metricLineWidth(0.3, latitude, 1));
  map.setPaintProperty(SELECTION_HALO, 'line-width', metricLineWidth(designWidth, latitude, 2, 8));
}

export interface NetworkAppearance {
  basemap: Basemap;
  showOsmRoads: boolean;
  osmOpacity: number;
  customStyle: 'map' | 'design';
  laneMarkings: boolean;
  roadBands: boolean;
}

/** Colours/opacity for the chosen basemap and custom-road style. */
export function applyNetworkAppearance(map: MlMap, a: NetworkAppearance): void {
  const sat = a.basemap === 'satellite';
  const osmOpacity = !a.showOsmRoads ? 0 : sat ? a.osmOpacity : 1;
  const tunnel = (o: number, level: Level) => (level === 'tunnel' ? o * 0.45 : o);
  const design = a.customStyle === 'design';
  const kindOpacity = (level: Level): ExpressionSpecification =>
    ['case', ['==', ['get', 'kind'], 'osm'], tunnel(osmOpacity, level), tunnel(1, level)];
  const fill: ExpressionSpecification = design
    ? ['case', ['==', ['get', 'kind'], 'custom'], ['coalesce', ['get', 'designFill'], ['get', 'colour']], ROAD_FILL_COLOURS]
    : RD_MAP_FILL;
  for (const level of LEVELS) {
    map.setPaintProperty(osmLayerId(level, 'fill'), 'line-opacity', tunnel(osmOpacity, level));
    map.setPaintProperty(osmLayerId(level, 'casing'), 'line-opacity', tunnel(osmOpacity, level));
    map.setPaintProperty(osmLayerId(level, 'casing'), 'line-color', sat ? '#101418' : level === 'bridge' ? BRIDGE_CASING_COLOURS : ROAD_CASING_COLOURS);
    map.setPaintProperty(rdLayerId(level, 'fill'), 'line-opacity', kindOpacity(level));
    map.setPaintProperty(rdLayerId(level, 'casing'), 'line-opacity', kindOpacity(level));
    map.setPaintProperty(rdLayerId(level, 'fill'), 'line-color', fill);
  }
  for (const id of OSM_MARKING_LAYERS) {
    map.setLayoutProperty(id, 'visibility', a.laneMarkings && osmOpacity > 0 ? 'visible' : 'none');
    map.setPaintProperty(id, 'line-opacity', ['interpolate', ['linear'], ['zoom'], OSM_MARKING_MIN_ZOOM, 0, 17.3, 0.9 * osmOpacity]);
  }
  for (const id of MARKING_LAYERS) {
    map.setLayoutProperty(id, 'visibility', a.laneMarkings ? 'visible' : 'none');
    map.setPaintProperty(id, 'line-color', ['get', design ? 'designInk' : 'mapInk']);
  }
  for (const id of MARKING_AREA_LAYERS) {
    map.setLayoutProperty(id, 'visibility', a.laneMarkings ? 'visible' : 'none');
    map.setPaintProperty(id, 'fill-color', ['get', design ? 'designInk' : 'mapInk']);
  }
  const bc = sat ? BAND_COLOURS.satellite : BAND_COLOURS.map;
  for (const id of BAND_LAYERS) map.setLayoutProperty(id, 'visibility', a.roadBands ? 'visible' : 'none');
  for (const l of ['ground', 'bridge'] as const) {
    map.setPaintProperty(bandLayerId(l, 'under'), 'fill-color', bandFill(bc));
    map.setPaintProperty(bandLayerId(l, 'under'), 'fill-opacity', bandFade(['case', ['==', ['get', 'surface'], 'grass'], bc.grassOpacity, 1]));
    map.setPaintProperty(bandLayerId(l, 'barrier'), 'line-color', bc.barrier);
  }
  for (const id of [RD_TAPER_FILL, RD_UNDER_FILL]) map.setPaintProperty(id, 'line-color', fill);
  map.setPaintProperty(RD_TAPER_CASING, 'line-color', sat ? '#101418' : RD_MAP_CASING);
  map.setPaintProperty(RD_GORE_NOSE, 'line-color', sat ? '#101418' : ROAD_CASING_COLOURS);
  for (const id of [JUNCTION_FILL, JUNCTION_RING, RD_GORE_FILL]) map.setPaintProperty(id, 'fill-color', design ? ['get', 'colour'] : ROAD_FILL_COLOURS);
  map.setPaintProperty(JUNCTION_MEDIAN_GAP, 'line-color', design ? ['get', 'colour'] : ROAD_FILL_COLOURS);
  map.setPaintProperty(JUNCTION_ISLAND, 'fill-color', ['case', ['get', 'painted'], '#ffffff', sat ? '#5d7a45' : '#d8e8c8']);
}
