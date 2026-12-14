import type { MapController } from './MapController';

/** The single active map controller, for UI commands (search, fit, save view). */
let current: MapController | null = null;

export function setMapController(c: MapController | null): void {
  current = c;
}

export function getMapController(): MapController | null {
  return current;
}
