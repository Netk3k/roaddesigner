import type { MapMouseEvent } from 'maplibre-gl';
import type { MapTool, ToolContext } from './types';

export class DeleteTool implements MapTool {
  readonly cursor = 'not-allowed';
  constructor(private ctx: ToolContext) {}

  onClick(e: MapMouseEvent): void {
    const id = this.ctx.hitTestRoad(e.point);
    if (id) this.ctx.store.getState().deleteRoad(id);
  }

  onMouseMove(e: MapMouseEvent): void {
    this.ctx.setCursor(this.ctx.hitTestRoad(e.point) ? 'pointer' : 'not-allowed');
  }
}
