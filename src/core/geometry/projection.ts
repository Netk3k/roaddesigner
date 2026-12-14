import type { LngLat } from '../types';

/** WGS84 equatorial radius (metres), as used by Web Mercator. */
export const EARTH_RADIUS = 6378137;
export const EARTH_CIRCUMFERENCE = 2 * Math.PI * EARTH_RADIUS; // 40 075 016.686 m
const DEG = Math.PI / 180;

/**
 * Local tangent-plane (equirectangular) projection around an origin. Accurate to
 * centimetres over the few-kilometre extents of a road design, and the basis for
 * metric geometry (curves, offsets) and a future Three.js scene.
 */
export interface LocalProjection {
  origin: LngLat;
  toLocal(p: LngLat): [number, number];
  toLngLat(xy: [number, number]): LngLat;
}

export function createLocalProjection(origin: LngLat): LocalProjection {
  const [lng0, lat0] = origin;
  const kx = EARTH_RADIUS * DEG * Math.cos(lat0 * DEG);
  const ky = EARTH_RADIUS * DEG;
  return {
    origin,
    toLocal: ([lng, lat]) => [(lng - lng0) * kx, (lat - lat0) * ky],
    toLngLat: ([x, y]) => [lng0 + x / kx, lat0 + y / ky],
  };
}

/** Screen pixels per metre for MapLibre (512 px tiles) at a zoom and latitude. */
export function pixelsPerMetre(zoom: number, latitude: number): number {
  return (512 * 2 ** zoom) / (EARTH_CIRCUMFERENCE * Math.cos(latitude * DEG));
}
