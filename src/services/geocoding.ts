import { NOMINATIM_SEARCH_URL } from '../config/mapProviders';
import type { LngLat } from '../core/types';

export interface GeocodeResult {
  id: string;
  label: string;
  detail: string;
  center: LngLat;
  /** [south-west, north-east] */
  bounds: [LngLat, LngLat] | null;
}

/**
 * Parse a coordinate query such as "51.5072, -0.1276" (lat, lon) or
 * "-0.1276 51.5072 lnglat". Returns null when the text is not a coordinate.
 */
export function parseCoordinates(q: string): LngLat | null {
  const m = q.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)(\s*lnglat)?$/i);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const [lng, lat] = m[3] ? [a, b] : [b, a];
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return [lng, lat];
}

export interface NominatimItem {
  place_id: number;
  display_name: string;
  name?: string;
  lat: string;
  lon: string;
  type?: string;
  category?: string;
  boundingbox?: string[];
}

/**
 * Search places with Nominatim. Per the usage policy this is only called on an
 * explicit submit (no search-as-you-type) and requests are serialised.
 */
export async function searchPlaces(query: string, signal?: AbortSignal): Promise<GeocodeResult[]> {
  const coords = parseCoordinates(query);
  if (coords) {
    return [{
      id: `coord:${coords.join(',')}`,
      label: `${coords[1].toFixed(6)}, ${coords[0].toFixed(6)}`,
      detail: 'Coordinates (lat, lon)',
      center: coords,
      bounds: null,
    }];
  }
  const url = new URL(NOMINATIM_SEARCH_URL);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '8');
  url.searchParams.set('addressdetails', '0');
  url.searchParams.set('accept-language', navigator.language || 'en');
  await throttle();
  let res: Response;
  try {
    res = await fetch(url, { signal });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new Error('Search service unreachable – check your connection and try again.');
  }
  if (!res.ok) throw new Error(`Search failed (HTTP ${res.status}). Please try again shortly.`);
  return parseNominatimResults((await res.json()) as NominatimItem[]);
}

/** Convert Nominatim jsonv2 results into map targets. */
export function parseNominatimResults(items: NominatimItem[]): GeocodeResult[] {
  return items.map((it) => {
    const [label, ...rest] = it.display_name.split(', ');
    const bb = it.boundingbox?.map(Number);
    return {
      id: String(it.place_id),
      label: it.name || label,
      detail: [rest.join(', '), it.type?.replace(/_/g, ' ')].filter(Boolean).join(' · '),
      center: [Number(it.lon), Number(it.lat)] as LngLat,
      // Nominatim bbox order: [south, north, west, east]
      bounds: bb && bb.length === 4 && bb.every(Number.isFinite) ? [[bb[2], bb[0]], [bb[3], bb[1]]] : null,
    };
  });
}

let lastRequest = 0;
async function throttle(): Promise<void> {
  const wait = lastRequest + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequest = Date.now();
}
