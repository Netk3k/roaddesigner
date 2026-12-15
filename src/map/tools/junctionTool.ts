import type { MapMouseEvent } from 'maplibre-gl';
import { haversine } from '../../core/geometry/measure';
import { roadsInBox } from '../../core/network/junctionGeometry';
import { findCrossings } from '../../core/network/roadOps';
import type { LngLat } from '../../core/types';
import { createJunctionAt } from '../designOps';
import { crossingTargets } from '../osm';
import { selectionHandles } from './handles';
import { deleteSelection } from './selectTool';
import type { MapTool, ToolContext } from './types';

const CROSSING_PICK_PX = 30;

/**
 * Create junctions: click where roads cross or meet (designed or real roads),
 * or on an existing junction to select it. The junction is then customised in
 * the properties panel.
 */
export class JunctionTool implements MapTool {
  readonly cursor = 'crosshair';
  private candidate: LngLat | null = null;
  private busy = false;

  constructor(private ctx: ToolContext) {}

  activate(): void { this.refresh(); }
  refresh(): void { this.render(); }

  onMouseMove(e: MapMouseEvent): void {
    const h = this.ctx.hitTestHandle(e.point);
    this.candidate = h?.role === 'junction' ? null : this.locate(e);
    this.ctx.setCursor(h?.role === 'junction' ? 'pointer' : this.candidate ? 'crosshair' : 'not-allowed');
    this.render();
  }

  async onClick(e: MapMouseEvent): Promise<void> {
    if (this.busy) return;
    const s = this.ctx.store.getState();
    const h = this.ctx.hitTestHandle(e.point);
    if (h?.role === 'junction' && h.id) {
      s.selectJunction(h.id);
      this.render();
      return;
    }
    const pos = this.locate(e);
    if (!pos) {
      s.notify('Click where roads cross or meet to create a junction.');
      return;
    }
    this.busy = true;
    try {
      await createJunctionAt(this.ctx.map, pos);
    } finally {
      this.busy = false;
      this.render();
    }
  }

  onKeyDown(e: KeyboardEvent): boolean {
    return deleteSelection(this.ctx, e);
  }

  /** Best junction position near the cursor: a crossing, else a point on a road. */
  private locate(e: MapMouseEvent): LngLat | null {
    const map = this.ctx.map;
    const doc = this.ctx.doc();
    let best: { p: LngLat; d: number } | null = null;
    // Only crossings within reach of the cursor count: look at the roads and map data around it.
    const R = CROSSING_PICK_PX;
    const box: [[number, number], [number, number]] = [[e.point.x - R, e.point.y - R], [e.point.x + R, e.point.y + R]];
    const corners = [map.unproject(box[0]), map.unproject(box[1]), map.unproject([box[0][0], box[1][1]]), map.unproject([box[1][0], box[0][1]])];
    const lng = corners.map((c) => c.lng), lat = corners.map((c) => c.lat);
    const near = roadsInBox([Math.min(...lng), Math.min(...lat), Math.max(...lng), Math.max(...lat)], doc.roads, 5);
    for (const road of near) {
      for (const c of findCrossings(road, crossingTargets(map, doc, road.controlPoints, road.id, { roads: near, box }))) {
        const sp = map.project(c.point);
        const d = Math.hypot(sp.x - e.point.x, sp.y - e.point.y);
        if (d < CROSSING_PICK_PX && (!best || d < best.d)) best = { p: c.point, d };
      }
    }
    if (best) return best.p;
    const snap = this.ctx.snap(e.point);
    if (!snap || snap.kind === 'junction') return null;
    // Avoid stacking a junction right next to an existing one.
    if (doc.junctions.some((j) => haversine(j.position, snap.point) < 4)) return null;
    return snap.point;
  }

  private render(): void {
    const features = selectionHandles(this.ctx, { junctions: true });
    if (this.candidate) features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: this.candidate }, properties: { role: 'snap' } });
    this.ctx.setOverlay(features);
  }
}
