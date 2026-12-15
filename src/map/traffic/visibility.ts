/**
 * What live traffic shows at each zoom: Google-style density lines, vehicle
 * sprites, or both. Pure functions of the Traffic Visualisation settings, so
 * the map layers, the worker and the panel all agree.
 */

export type TrafficShow = 'density' | 'vehicles' | 'both';

export interface TrafficView {
  /** Density lines on/off. */
  overlay: boolean;
  /** Lines when zoomed out, vehicles when zoomed in. */
  autoSwitch: boolean;
  /** Auto switching: the zoom where lines hand over to vehicles. */
  switchZoom: number;
  /** Without auto switching: what to show at every zoom. */
  show: TrafficShow;
  /** Auto switching: keep faint lines under the vehicles. */
  linesUnderVehicles: boolean;
  /** Colour quiet minor roads too (normally only congested ones show). */
  minorRoads: boolean;
}

export const DEFAULT_TRAFFIC_VIEW: TrafficView = {
  overlay: true, autoSwitch: true, switchZoom: 16, show: 'both', linesUnderVehicles: false, minorRoads: false,
};

export const SWITCH_ZOOM_RANGE: [number, number] = [14, 18];
/** Width of the cross-fade around the switch zoom. */
const FADE = 0.5;
/** Without auto switching, vehicles appear from here (smaller is unreadable). */
const MANUAL_VEHICLE_FADE: [number, number] = [14, 15];
/** Opacity of lines drawn under vehicles. */
const UNDER = 0.35;

/** Zoom range over which vehicle sprites fade in; null when vehicles are never shown. */
export function vehicleFade(v: TrafficView): [number, number] | null {
  if (v.autoSwitch) return [v.switchZoom - FADE, v.switchZoom + FADE];
  return v.show === 'density' ? null : MANUAL_VEHICLE_FADE;
}

/** Opacity (0–1) of the vehicle sprites at a zoom. */
export function vehicleAlpha(v: TrafficView, zoom: number): number {
  const f = vehicleFade(v);
  if (!f) return 0;
  const t = Math.max(0, Math.min(1, (zoom - f[0]) / (f[1] - f[0])));
  return t * t * (3 - 2 * t);
}

export const vehiclesShown = (v: TrafficView, zoom: number) => vehicleAlpha(v, zoom) > 0;

/**
 * Line opacity against zoom, as [zoom, opacity] stops (linear between them,
 * constant beyond the ends).
 */
export function lineOpacityStops(v: TrafficView): [number, number][] {
  if (!v.overlay) return [[0, 0]];
  if (v.autoSwitch) {
    return [[v.switchZoom - FADE, 1], [v.switchZoom + FADE, v.linesUnderVehicles ? UNDER : 0]];
  }
  if (v.show === 'vehicles') return [[0, 0]];
  if (v.show === 'density') return [[0, 1]];
  // Both: full lines until the vehicles appear, then a little softer beneath them.
  return [[MANUAL_VEHICLE_FADE[0], 1], [MANUAL_VEHICLE_FADE[1] + 1, 0.7]];
}

export function lineOpacity(v: TrafficView, zoom: number): number {
  const s = lineOpacityStops(v);
  if (zoom <= s[0][0]) return s[0][1];
  for (let i = 1; i < s.length; i++) {
    if (zoom <= s[i][0]) {
      const [z0, a0] = s[i - 1], [z1, a1] = s[i];
      return a0 + ((zoom - z0) / (z1 - z0)) * (a1 - a0);
    }
  }
  return s[s.length - 1][1];
}

export const linesShown = (v: TrafficView, zoom: number) => lineOpacity(v, zoom) > 0;

/**
 * Only lines on screen (no vehicles to draw, so the simulated area may be
 * bigger and cover more of a zoomed-out view).
 */
export const linesOnly = (v: TrafficView, zoom: number) => linesShown(v, zoom) && !vehiclesShown(v, zoom);

/** A short hint for the panel about what the current zoom shows, or null. */
export function zoomHint(v: TrafficView, zoom: number): string | null {
  const vehicles = vehiclesShown(v, zoom), lines = linesShown(v, zoom);
  const f = vehicleFade(v);
  if (!vehicles && !lines) {
    return f ? `Zoom in past ${f[0].toFixed(1)} to see the vehicles.` : 'Turn the density overlay on to see the traffic.';
  }
  if (!vehicles && f) return `Zoom in past ${f[0].toFixed(1)} to see the vehicles.`;
  return null;
}
