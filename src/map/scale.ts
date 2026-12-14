import type { ExpressionSpecification } from 'maplibre-gl';
import { pixelsPerMetre } from '../core/geometry/projection';

type NumExpr = number | ExpressionSpecification;

export const SCALE_MIN_ZOOM = 0;
export const SCALE_MAX_ZOOM = 24;

/**
 * Line width (px) that renders `metres` at true ground scale at every zoom.
 *
 * Between stops MapLibre interpolates `exponential 2`, which reproduces
 * `metres × k × 2^zoom` exactly (constant pixel offsets cancel out), so the
 * width is correct at fractional zoom levels too. `minPx` keeps the line
 * visible when the real width would be sub-pixel. `extraPx` adds a fixed
 * screen-space margin (casings, selection halos).
 */
export function metricLineWidth(metres: NumExpr, latitude: number, minPx: NumExpr = 1, extraPx = 0): ExpressionSpecification {
  const stops: (number | ExpressionSpecification)[] = [];
  for (let z = SCALE_MIN_ZOOM; z <= SCALE_MAX_ZOOM; z++) {
    const k = pixelsPerMetre(z, latitude);
    const scaled: ExpressionSpecification = ['*', metres, k];
    const withMin: ExpressionSpecification = ['max', minPx, scaled];
    stops.push(z, extraPx ? ['+', withMin, extraPx] : withMin);
  }
  return ['interpolate', ['exponential', 2], ['zoom'], ...stops] as ExpressionSpecification;
}

/** True when the latitude moved enough that widths drift by more than ~0.5 %. */
export function latitudeScaleChanged(prevLat: number, nextLat: number): boolean {
  const c0 = Math.cos((prevLat * Math.PI) / 180);
  const c1 = Math.cos((nextLat * Math.PI) / 180);
  return Math.abs(c1 / c0 - 1) > 0.005;
}
