/**
 * Real-world paved widths (metres) for OpenStreetMap roads, keyed by the
 * OpenMapTiles `transportation.class` attribute.
 *
 * OSM maps dual carriageways and motorways as one way per carriageway, so the
 * one-way widths describe a single carriageway (lanes + shoulder), while
 * two-way widths cover the whole road. Values are typical UK/EU cross-sections;
 * the vector tiles do not include per-way `lanes`/`width` tags.
 */
export interface OsmClassWidth {
  twoWay: number;
  oneWay: number;
  /** Width when the way is a link/ramp (slip road). */
  ramp: number;
  /** Minimum on-screen width in pixels so the road stays visible when zoomed out. */
  minPx: number;
  /** Rendering order, higher draws on top. */
  rank: number;
  /** Lowest zoom at which the map data (OpenMapTiles) includes roads of this class. */
  minZoom: number;
}

export const OSM_ROAD_CLASS_WIDTHS: Record<string, OsmClassWidth> = {
  motorway: { twoWay: 28, oneWay: 14.25, ramp: 7.5, minPx: 1.6, rank: 9, minZoom: 4 },
  trunk: { twoWay: 10, oneWay: 9.3, ramp: 7, minPx: 1.4, rank: 8, minZoom: 5 },
  primary: { twoWay: 9, oneWay: 7.3, ramp: 6.5, minPx: 1.2, rank: 7, minZoom: 7 },
  secondary: { twoWay: 7.5, oneWay: 6.5, ramp: 6, minPx: 1, rank: 6, minZoom: 9 },
  tertiary: { twoWay: 6.5, oneWay: 5.5, ramp: 5.5, minPx: 0.9, rank: 5, minZoom: 11 },
  busway: { twoWay: 6.5, oneWay: 3.7, ramp: 3.7, minPx: 0.6, rank: 4, minZoom: 12 },
  raceway: { twoWay: 12, oneWay: 12, ramp: 8, minPx: 0.6, rank: 4, minZoom: 12 },
  minor: { twoWay: 5.5, oneWay: 4, ramp: 4, minPx: 0.6, rank: 3, minZoom: 12 },
  service: { twoWay: 4, oneWay: 3.5, ramp: 3.5, minPx: 0.4, rank: 2, minZoom: 13 },
  track: { twoWay: 3, oneWay: 3, ramp: 3, minPx: 0.4, rank: 1, minZoom: 13 },
};

export const OSM_ROAD_CLASSES = Object.keys(OSM_ROAD_CLASS_WIDTHS);

/** Plain lookup, used by tests and any non-MapLibre renderer. */
export function osmRoadWidth(cls: string, opts: { oneway?: boolean; ramp?: boolean } = {}): number {
  const w = OSM_ROAD_CLASS_WIDTHS[cls];
  if (!w) return 0;
  if (opts.ramp) return w.ramp;
  return opts.oneway ? w.oneWay : w.twoWay;
}

/**
 * Map fill colours by road class, shared by real roads and designed roads so
 * both look identical: a single and a dual carriageway of the same class get
 * the same colour, as on real maps.
 */
export const ROAD_CLASS_FILL: Record<string, string> = {
  motorway: '#f0a25a',
  trunk: '#f6c165',
  primary: '#fcd98a',
  secondary: '#fdf0a8',
  track: '#efe6d4',
};
export const DEFAULT_ROAD_FILL = '#ffffff';

export const mapColour = (cls: string): string => ROAD_CLASS_FILL[cls] ?? DEFAULT_ROAD_FILL;

/** Road edge (casing) colour per class on the map basemap. */
export const ROAD_CLASS_CASING: Record<string, string> = {
  motorway: '#b8692b', trunk: '#c08a36', primary: '#bf9f55', secondary: '#b8ad78',
};
export const DEFAULT_ROAD_CASING = '#b3aca1';
export const casingColour = (cls: string): string => ROAD_CLASS_CASING[cls] ?? DEFAULT_ROAD_CASING;
