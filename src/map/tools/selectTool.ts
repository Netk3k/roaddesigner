import type { MapMouseEvent } from 'maplibre-gl';
import { selectionHandles } from './handles';
import type { MapTool, ToolContext } from './types';

export class SelectTool implements MapTool {
  readonly cursor = '';
  /** Outline of the selected real road (its rendered pieces), shown while it stays selected. */
  private osmOutline: { osmId: number; features: GeoJSON.Feature[] } | null = null;
  constructor(private ctx: ToolContext) {}

  activate(): void { this.refresh(); }
  refresh(): void {
    const pick = this.ctx.store.getState().selectedOsm;
    const outline = pick && this.osmOutline?.osmId === pick.osmId ? this.osmOutline.features : [];
    this.ctx.setOverlay([...outline, ...selectionHandles(this.ctx)]);
  }

  onClick(e: MapMouseEvent): void {
    const s = this.ctx.store.getState();
    const junction = this.ctx.hitTestJunction(e.point);
    if (junction) { s.selectJunction(junction); return; }
    const road = this.ctx.hitTestRoad(e.point);
    if (road) { s.selectRoad(road); return; }
    // A real-world road: select it so the panel can offer to upgrade it.
    const osm = this.ctx.hitTestOsm(e.point);
    if (osm) {
      const feats = this.ctx.map.queryRenderedFeatures([[e.point.x - 4, e.point.y - 4], [e.point.x + 4, e.point.y + 4]], {
        layers: ['osm-ground-fill', 'osm-bridge-fill', 'osm-tunnel-fill', 'rd-ground-fill', 'rd-bridge-fill', 'rd-tunnel-fill'],
      });
      this.osmOutline = {
        osmId: osm.osmId,
        features: feats
          .filter((f) => f.id === osm.osmId || f.properties?.osmId === osm.osmId)
          .map((f) => ({ type: 'Feature', geometry: f.geometry, properties: { role: 'hover-line', width: 8 } }) as GeoJSON.Feature),
      };
      s.selectOsm({ osmId: osm.osmId, at: [e.lngLat.lng, e.lngLat.lat], attributes: osm.attributes });
    } else s.selectRoad(null);
    this.refresh();
  }

  onMouseMove(e: MapMouseEvent): void {
    this.ctx.setCursor(this.ctx.hitTestJunction(e.point) || this.ctx.hitTestRoad(e.point) || this.ctx.hitTestOsm(e.point) ? 'pointer' : '');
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
  if (!s.selectedRoadId && !s.selectedJunctionId && !s.selectedOsm) return false;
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
  if (e.key === 'Escape' && (s.selectedRoadId || s.selectedJunctionId || s.selectedOsm)) {
    s.selectRoad(null);
    return true;
  }
  return false;
}
