import type { MapMouseEvent } from 'maplibre-gl';
import { createLocalProjection } from '../../core/geometry/projection';
import type { LngLat } from '../../core/types';
import { placeRoundabout } from '../designOps';
import { selectionHandles } from './handles';
import { deleteSelection } from './selectTool';
import type { MapTool, ToolContext } from './types';

/** A circle of radius r metres around a point, as a closed lon/lat ring. */
function circle(at: LngLat, r: number, n = 64): LngLat[] {
  const p = createLocalProjection(at);
  const out: LngLat[] = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push(p.toLngLat([Math.cos(a) * r, Math.sin(a) * r]));
  }
  return out;
}

/**
 * Place a roundabout anywhere, with no roads attached yet: on the ground
 * (roads across it join it) or overhead on a bridge (a grade-separated
 * interchange over the road beneath). Roads drawn onto its ring afterwards
 * become its arms.
 */
export class RoundaboutTool implements MapTool {
  readonly cursor = 'crosshair';
  private hover: LngLat | null = null;
  private busy = false;

  constructor(private ctx: ToolContext) {}

  activate(): void { this.refresh(); }
  refresh(): void { this.render(); }

  onMouseMove(e: MapMouseEvent): void {
    const h = this.ctx.hitTestHandle(e.point);
    this.hover = h?.role === 'junction' ? null : [e.lngLat.lng, e.lngLat.lat];
    this.ctx.setCursor(h?.role === 'junction' ? 'pointer' : 'crosshair');
    this.render();
  }

  async onClick(e: MapMouseEvent): Promise<void> {
    if (this.busy) return;
    const h = this.ctx.hitTestHandle(e.point);
    if (h?.role === 'junction' && h.id) {
      this.ctx.store.getState().selectJunction(h.id);
      return;
    }
    this.busy = true;
    try {
      await placeRoundabout(this.ctx.map, [e.lngLat.lng, e.lngLat.lat]);
    } finally {
      this.busy = false;
      this.render();
    }
  }

  onKeyDown(e: KeyboardEvent): boolean {
    return deleteSelection(this.ctx, e);
  }

  private render(): void {
    const features = selectionHandles(this.ctx);
    if (this.hover) {
      const o = this.ctx.store.getState().toolOptions;
      for (const r of [o.roundaboutRadius, Math.min(o.roundaboutIsland, o.roundaboutRadius - 3)]) {
        if (r > 0.5) features.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: circle(this.hover, r) }, properties: { role: 'draft-line' } });
      }
    }
    this.ctx.setOverlay(features);
  }
}
