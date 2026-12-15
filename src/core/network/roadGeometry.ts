import { roadCentreline } from '../geometry/curve';
import { createLocalProjection, type LocalProjection } from '../geometry/projection';
import { cumulative, nearestOnLine, type XY } from '../geometry/polyline';
import type { LngLat, Road } from '../types';

/** Rendered centreline of a road in lon/lat and in local metres. */
export interface RoadGeometry {
  line: LngLat[];
  xy: XY[];
  cum: number[];
  length: number;
  proj: LocalProjection;
}

/**
 * Geometry by control points (roads are immutable: an edit makes new control
 * points, a renamed road keeps the same ones), so redrawing a design reuses
 * the centrelines of every road that hasn't moved. Results are shared: read only.
 */
const cache = new WeakMap<LngLat[], { curved: boolean; g: RoadGeometry }>();

export function roadGeometry(road: Road, proj?: LocalProjection): RoadGeometry {
  if (proj) return computeGeometry(road, proj);
  const hit = cache.get(road.controlPoints);
  if (hit && hit.curved === road.properties.curved) return hit.g;
  const g = computeGeometry(road);
  cache.set(road.controlPoints, { curved: road.properties.curved, g });
  return g;
}

function computeGeometry(road: Road, proj?: LocalProjection): RoadGeometry {
  const line = roadCentreline(road.controlPoints, road.properties.curved);
  const p = proj ?? createLocalProjection(line[0]);
  const xy = line.map(p.toLocal);
  const cum = cumulative(xy);
  return { line, xy, cum, length: cum[cum.length - 1] ?? 0, proj: p };
}

/** Distance of each control point along the rendered centreline. */
export function controlPointDistances(road: Road, g = roadGeometry(road)): number[] {
  return road.controlPoints.map((cp) => nearestOnLine(g.xy, g.proj.toLocal(cp), g.cum).along);
}
