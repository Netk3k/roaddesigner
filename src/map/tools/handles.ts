import { pointAt } from '../../core/geometry/polyline';
import { controlPointDistances, roadGeometry } from '../../core/network/roadGeometry';
import { selectSelectedRoad } from '../../state/store';
import type { ToolContext } from './types';

/** Handles for the selected road (vertices, optional midpoints) and all junctions. */
export function selectionHandles(ctx: ToolContext, opts: { midpoints?: boolean; junctions?: boolean } = {}): GeoJSON.Feature[] {
  const s = ctx.store.getState();
  const features: GeoJSON.Feature[] = [];
  const road = selectSelectedRoad(s);
  if (road) {
    road.controlPoints.forEach((p, index) =>
      features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: p }, properties: { role: 'vertex', index, id: road.id } }));
    if (opts.midpoints) {
      const g = roadGeometry(road);
      const d = controlPointDistances(road, g);
      for (let i = 1; i < d.length; i++) {
        const mid = g.proj.toLngLat(pointAt(g.xy, (d[i - 1] + d[i]) / 2, g.cum).point);
        features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: mid }, properties: { role: 'midpoint', index: i, id: road.id } });
      }
    }
  }
  if (opts.junctions !== false) {
    for (const j of s.history.present.junctions) {
      features.push({
        type: 'Feature', geometry: { type: 'Point', coordinates: j.position },
        properties: { role: 'junction', id: j.id, selected: j.id === s.selectedJunctionId },
      });
    }
  }
  return features;
}
