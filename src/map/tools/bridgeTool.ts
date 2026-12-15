import type { MapMouseEvent } from 'maplibre-gl';
import { haversine } from '../../core/geometry/measure';
import { nearestOnLine } from '../../core/geometry/polyline';
import { roadGeometry } from '../../core/network/roadGeometry';
import { addStructure, findCrossings, structuresForCrossings } from '../../core/network/roadOps';
import { crossingTargets } from '../osm';
import { selectionHandles } from './handles';
import { lngLatOf, type MapTool, type ToolContext } from './types';

const PICK_CROSSING_PX = 60;

/**
 * Carry a designed road over (or, with Shift, under) whatever it crosses.
 * Click a designed road near a crossing: the bridge span is sized to clear the
 * other road. Clicking away from crossings adds a 30 m span. Any junction at
 * that crossing is removed, so the roads no longer connect.
 */
export class BridgeTool implements MapTool {
  readonly cursor = 'crosshair';
  constructor(private ctx: ToolContext) {}

  activate(): void {
    // Shift-click makes a tunnel, so MapLibre's shift-drag box zoom is paused.
    this.ctx.map.boxZoom.disable();
    this.refresh();
  }
  deactivate(): void { this.ctx.map.boxZoom.enable(); }
  refresh(): void { this.ctx.setOverlay(selectionHandles(this.ctx, { junctions: false })); }

  onMouseMove(e: MapMouseEvent): void {
    this.ctx.setCursor(this.ctx.hitTestRoad(e.point, 8) ? 'pointer' : 'crosshair');
  }

  onClick(e: MapMouseEvent): void {
    const s = this.ctx.store.getState();
    const roadId = this.ctx.hitTestRoad(e.point, 8);
    if (!roadId) {
      s.notify(this.ctx.hitTestOsm(e.point)
        ? 'Click the designed road that should pass over (bridges are added to designed roads).'
        : 'Click a designed road to add a bridge.');
      return;
    }
    const doc = this.ctx.doc();
    const road = doc.roads.find((r) => r.id === roadId)!;
    const kind = e.originalEvent.shiftKey ? 'tunnel' : 'bridge';
    const map = this.ctx.map;
    const crossings = findCrossings(road, crossingTargets(map, doc, roadGeometry(road).line, road.id));
    const near = crossings
      .map((c) => ({ c, d: Math.hypot(map.project(c.point).x - e.point.x, map.project(c.point).y - e.point.y) }))
      .filter((x) => x.d < PICK_CROSSING_PX)
      .sort((a, b) => a.d - b.d)[0];
    let updated;
    if (near) {
      updated = structuresForCrossings(road, [near.c], kind);
    } else {
      const g = roadGeometry(road);
      const along = nearestOnLine(g.xy, g.proj.toLocal(lngLatOf(e)), g.cum).along;
      updated = addStructure(road, kind, along - 15, along + 15);
    }
    const at = near?.c.point;
    s.applyDoc((d) => ({
      ...d,
      roads: d.roads.map((r) => (r.id === road.id ? updated : r)),
      junctions: at ? d.junctions.filter((j) => haversine(j.position, at) > 6) : d.junctions,
    }));
    s.selectRoad(road.id);
    s.notify(`${kind === 'bridge' ? 'Bridge' : 'Tunnel'} added${near ? ' over the crossing' : ''} – adjust its extent in the properties panel.`);
    this.refresh();
  }
}
