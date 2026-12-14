/**
 * Real-world map data providers. All URLs used by the map live here so the
 * imagery provider can be swapped (or licensed differently) in one place.
 */

/** OpenFreeMap: OpenStreetMap vector tiles in the OpenMapTiles schema. Free, no key. */
export const OSM_VECTOR_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
export const OSM_VECTOR_SOURCE_ID = 'openmaptiles';

export interface RasterProvider {
  id: string;
  label: string;
  tiles: string[];
  tileSize: number;
  maxzoom: number;
  attribution: string;
}

const MAPTILER_KEY = (import.meta.env.VITE_MAPTILER_KEY as string | undefined)?.trim();

const ESRI_WORLD_IMAGERY: RasterProvider = {
  id: 'esri-world-imagery',
  label: 'Esri World Imagery',
  tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
  tileSize: 256,
  maxzoom: 19,
  attribution:
    'Imagery © <a href="https://www.esri.com/" target="_blank" rel="noopener">Esri</a>, Maxar, Earthstar Geographics, and the GIS User Community',
};

const MAPTILER_SATELLITE: RasterProvider | null = MAPTILER_KEY
  ? {
      id: 'maptiler-satellite',
      label: 'MapTiler Satellite',
      tiles: [`https://api.maptiler.com/tiles/satellite-v2/{z}/{x}/{y}.jpg?key=${encodeURIComponent(MAPTILER_KEY)}`],
      tileSize: 512,
      maxzoom: 20,
      attribution:
        '<a href="https://www.maptiler.com/copyright/" target="_blank" rel="noopener">© MapTiler</a> <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>',
    }
  : null;

/** MapTiler is used when a key is configured, otherwise Esri World Imagery. */
export const SATELLITE_PROVIDER: RasterProvider = MAPTILER_SATELLITE ?? ESRI_WORLD_IMAGERY;

/** Nominatim geocoder (OpenStreetMap). Usage policy: max 1 request/second, no autocomplete. */
export const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';

export const DEFAULT_VIEW = {
  // Central London – a dense, well-mapped road network to start from.
  center: [-0.1276, 51.5072] as [number, number],
  zoom: 14,
  bearing: 0,
  pitch: 0,
};
