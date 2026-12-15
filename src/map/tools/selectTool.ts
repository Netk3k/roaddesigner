import type { MapMouseEvent } from 'maplibre-gl';
import { selectionHandles } from './handles';
import type { MapTool, ToolContext } from './types';

export class SelectTool implements MapTool {
  readonly cursor = '';
  constructor(private ctx: ToolContext) {}

  activate(): void { this.refresh(); }
  refresh(): void { this.ctx.setOverlay(selectionHandles(this.ctx)); }

  onClick(e: MapMouseEvent): void {
    const s = this.ctx.store.getState();
    const junction = this.ctx.hitTestJunction(e.point);
    if (junction) s.selectJunction(junction);
    else s.selectRoad(this.ctx.hitTestRoad(e.point));
  }

  onMouseMove(e: MapMouseEvent): void {
    this.ctx.setCursor(this.ctx.hitTestJunction(e.point) || this.ctx.hitTestRoad(e.point) ? 'pointer' : '');
  }

  /** Right-click clears the selection. */
  onContextMenu(): void {
    clearSelection(this.ctx);
  }

  onKeyDown(e: KeyboardEvent): boolean {
    return deleteSelection(this.ctx, e);
  }
}

/** Deselect the selected road or junction; false when nothing was selected. */
export function clearSelection(ctx: ToolContext): boolean {
  const s = ctx.store.getState();
  if (!s.selectedRoadId && !s.selectedJunctionId) return false;
  s.selectRoad(null);
  s.selectJunction(null);
  return true;
}

export function deleteSelection(ctx: ToolContext, e: KeyboardEvent): boolean {
  const s = ctx.store.getState();
  if (e.key === 'Delete' || e.key === 'Backspace') {
    if (s.selectedRoadId) { s.deleteRoad(s.selectedRoadId); return true; }
    if (s.selectedJunctionId) { s.deleteJunction(s.selectedJunctionId); return true; }
  }
  if (e.key === 'Escape' && (s.selectedRoadId || s.selectedJunctionId)) {
    s.selectRoad(null);
    return true;
  }
  return false;
}
