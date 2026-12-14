import type { MapMouseEvent } from 'maplibre-gl';
import type { MapTool, ToolContext } from './types';

export class SelectTool implements MapTool {
  readonly cursor = '';
  constructor(private ctx: ToolContext) {}

  onClick(e: MapMouseEvent): void {
    this.ctx.store.getState().selectRoad(this.ctx.hitTestRoad(e.point));
  }

  onMouseMove(e: MapMouseEvent): void {
    this.ctx.setCursor(this.ctx.hitTestRoad(e.point) ? 'pointer' : '');
  }

  onKeyDown(e: KeyboardEvent): boolean {
    const s = this.ctx.store.getState();
    if ((e.key === 'Delete' || e.key === 'Backspace') && s.selectedRoadId) {
      s.deleteRoad(s.selectedRoadId);
      return true;
    }
    if (e.key === 'Escape' && s.selectedRoadId) {
      s.selectRoad(null);
      return true;
    }
    return false;
  }
}
