import type { MapMouseEvent } from 'maplibre-gl';
import { haversine } from '../../core/geometry/measure';
import { roadGeometry } from '../../core/network/roadGeometry';
import { insertControlPoint, moveControlPoint, removeControlPoint, translateRoad } from '../../core/network/roadOps';
import type { DesignDocument, LngLat, Road } from '../../core/types';
import { selectSelectedRoad } from '../../state/store';
import { selectionHandles } from './handles';
import { deleteSelection } from './selectTool';
import { lngLatOf, type MapTool, type ToolContext } from './types';

type Drag =
  | { kind: 'vertex'; roadId: string; index: number; original: Road; inserted: boolean }
  | { kind: 'road'; roadId: string; start: LngLat; original: Road }
  | { kind: 'junction'; id: string; start: LngLat; original: { position: LngLat; roads: Road[] } };

/** What a drag will change, shown as a preview until the mouse is released. */
interface Pending {
  roads: Road[];
  junction?: { id: string; position: LngLat };
}

/**
 * Edit roads and junctions:
 *  drag a white handle to move a control point · drag a blue midpoint to insert
 *  one · double-click / right-click a handle to delete it · drag the selected
 *  road to move it · drag a junction handle to move the junction (connected
 *  road ends follow).
 *
 * While dragging only a light preview is drawn; the design (road surfaces,
 * junction shapes, labels) is rebuilt once, when the mouse is released.
 */
export class EditTool implements MapTool {
  readonly cursor = '';
  private drag: Drag | null = null;
  private pending: Pending | null = null;
  private moved = false;
  private frame = 0;

  constructor(private ctx: ToolContext) {}

  activate(): void {
    this.ctx.map.doubleClickZoom.disable();
    this.refresh();
  }
  deactivate(): void {
    this.endDrag();
    this.ctx.map.doubleClickZoom.enable();
  }
  refresh(): void { this.ctx.setOverlay(selectionHandles(this.ctx, { midpoints: true })); }

  onMouseDown(e: MapMouseEvent): void {
    if (e.originalEvent.button !== 0) return;
    const s = this.ctx.store.getState();
    const handle = this.ctx.hitTestHandle(e.point);
    const road = selectSelectedRoad(s);
    this.moved = false;
    this.pending = null;
    if (handle?.role === 'vertex' && road) {
      this.drag = { kind: 'vertex', roadId: road.id, index: handle.index, original: road, inserted: false };
    } else if (handle?.role === 'midpoint' && road) {
      const withPoint = insertControlPoint(road, handle.index, lngLatOf(e));
      this.drag = { kind: 'vertex', roadId: road.id, index: handle.index, original: withPoint, inserted: true };
      this.pending = { roads: [withPoint] };
    } else if (handle?.role === 'junction' && handle.id) {
      const j = s.history.present.junctions.find((x) => x.id === handle.id);
      if (!j) return;
      s.selectJunction(j.id);
      this.drag = { kind: 'junction', id: j.id, start: lngLatOf(e), original: { position: j.position, roads: s.history.present.roads } };
    } else if (road && this.ctx.hitTestRoad(e.point) === road.id) {
      this.drag = { kind: 'road', roadId: road.id, start: lngLatOf(e), original: road };
    } else {
      return;
    }
    this.ctx.lockPan(true);
  }

  onMouseMove(e: MapMouseEvent): void {
    if (!this.drag) {
      const h = this.ctx.hitTestHandle(e.point);
      const road = selectSelectedRoad(this.ctx.store.getState());
      this.ctx.setCursor(h ? 'grab' : road && this.ctx.hitTestRoad(e.point) === road.id ? 'move' : this.ctx.hitTestRoad(e.point) ? 'pointer' : '');
      return;
    }
    this.moved = true;
    this.ctx.setCursor('grabbing');
    const p = lngLatOf(e);
    const d = this.drag;
    if (d.kind === 'vertex') {
      const road = d.original;
      const isEnd = d.index === 0 || d.index === road.controlPoints.length - 1;
      const snap = isEnd ? this.ctx.snap(e.point, d.roadId) : null;
      this.pending = { roads: [moveControlPoint(road, d.index, snap ? snap.point : p)] };
    } else if (d.kind === 'road') {
      this.pending = { roads: [translateRoad(d.original, p[0] - d.start[0], p[1] - d.start[1])] };
    } else {
      const dx = p[0] - d.start[0], dy = p[1] - d.start[1];
      const old = d.original.position;
      // Road points sitting on the junction move with it, keeping roads connected.
      const roads = d.original.roads
        .filter((r) => r.controlPoints.some((cp) => haversine(cp, old) < 1.5))
        .map((r) => ({ ...r, controlPoints: r.controlPoints.map((cp) => (haversine(cp, old) < 1.5 ? [cp[0] + dx, cp[1] + dy] as LngLat : cp)) }));
      this.pending = { roads, junction: { id: d.id, position: [old[0] + dx, old[1] + dy] } };
    }
    if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.showPreview(); });
  }

  onMouseUp(): void {
    const pending = this.pending;
    const d = this.drag;
    this.endDrag();
    if (!d || !pending || (!this.moved && !(d.kind === 'vertex' && d.inserted))) return;
    // One document change (and one undo step) for the whole drag.
    const s = this.ctx.store.getState();
    s.applyDoc((doc: DesignDocument) => ({
      ...doc,
      roads: doc.roads.map((r) => pending.roads.find((x) => x.id === r.id) ?? r),
      junctions: pending.junction
        ? doc.junctions.map((j) => (j.id === pending.junction!.id ? { ...j, position: pending.junction!.position } : j))
        : doc.junctions,
    }));
    this.refresh();
  }

  /** Ghost of the roads being dragged plus their handles; the real roads update on release. */
  private showPreview(): void {
    const pending = this.pending;
    if (!pending || !this.drag) return;
    const features: GeoJSON.Feature[] = [];
    for (const r of pending.roads) {
      features.push({
        type: 'Feature', geometry: { type: 'LineString', coordinates: roadGeometry(r).line },
        properties: { role: 'draft-line', width: r.properties.width, colour: '#22d3ee' },
      });
    }
    const dragged = pending.roads.find((r) => r.id === (this.drag as { roadId?: string }).roadId);
    dragged?.controlPoints.forEach((p, index) =>
      features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: p }, properties: { role: 'vertex', index, id: dragged.id } }));
    if (pending.junction) {
      features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: pending.junction.position }, properties: { role: 'junction', id: pending.junction.id, selected: true } });
    }
    this.ctx.setOverlay(features);
  }

  onClick(e: MapMouseEvent): void {
    if (this.moved) return;
    const s = this.ctx.store.getState();
    const h = this.ctx.hitTestHandle(e.point);
    if (h?.role === 'vertex' || h?.role === 'midpoint') return;
    if (h?.role === 'junction' && h.id) { s.selectJunction(h.id); return; }
    const junction = this.ctx.hitTestJunction(e.point);
    if (junction) { s.selectJunction(junction); return; }
    s.selectRoad(this.ctx.hitTestRoad(e.point));
  }

  onDoubleClick(e: MapMouseEvent): void {
    e.preventDefault();
    this.deleteVertexAt(e);
  }

  onContextMenu(e: MapMouseEvent): void {
    this.deleteVertexAt(e);
  }

  onKeyDown(e: KeyboardEvent): boolean {
    return deleteSelection(this.ctx, e);
  }

  private deleteVertexAt(e: MapMouseEvent): void {
    const s = this.ctx.store.getState();
    const h = this.ctx.hitTestHandle(e.point);
    const road = selectSelectedRoad(s);
    if (h?.role !== 'vertex' || !road) return;
    if (road.controlPoints.length <= 2) {
      s.notify('A road needs at least two points – use Remove to delete it.');
      return;
    }
    s.replaceRoad(removeControlPoint(road, h.index));
  }

  private endDrag(): void {
    if (this.drag) this.ctx.lockPan(false);
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.drag = null;
    this.pending = null;
  }
}
