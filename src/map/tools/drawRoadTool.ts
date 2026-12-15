import type { MapMouseEvent } from 'maplibre-gl';
import { roadCentreline } from '../../core/geometry/curve';
import { lineLength } from '../../core/geometry/measure';
import { createLocalProjection } from '../../core/geometry/projection';
import { simplify } from '../../core/geometry/polyline';
import { createRoadProperties } from '../../core/roadPresets';
import type { LngLat } from '../../core/types';
import { clearSelection } from './selectTool';
import { finishNewRoad } from '../designOps';
import { lngLatOf, type MapTool, type SnapResult, type ToolContext } from './types';

/** Clicks closer than this to the previous point (px) are ignored (double-click). */
const DUPLICATE_PX = 6;

/**
 * Draw a road.
 *  Dot-to-dot: click points (smoothed through every dot). Double-click / Enter
 *    finishes, Backspace removes the last point, Esc cancels.
 *  Freehand: press and drag to paint the road; release to finish. The stroke is
 *    simplified and smoothed into a clean alignment.
 * Road ends snap onto existing roads and junctions (green ring).
 */
export class DrawRoadTool implements MapTool {
  readonly cursor = 'crosshair';
  private points: LngLat[] = [];
  private hover: LngLat | null = null;
  private snaps: (SnapResult | null)[] = [];
  private hoverSnap: SnapResult | null = null;
  private stroke: LngLat[] | null = null;
  private busy = false;

  constructor(private ctx: ToolContext) {}

  private get opts() {
    return this.ctx.store.getState().toolOptions;
  }

  activate(): void {
    this.ctx.map.doubleClickZoom.disable();
    this.refresh();
  }

  deactivate(): void {
    this.reset();
    this.ctx.lockPan(false);
    this.ctx.map.doubleClickZoom.enable();
  }

  refresh(): void {
    // Freehand drawing uses the drag gesture, so map panning moves to the keyboard / zoom.
    this.ctx.lockPan(this.opts.drawMode === 'freehand');
    this.render();
  }

  private snapAt(e: MapMouseEvent): SnapResult | null {
    return this.opts.snap ? this.ctx.snap(e.point) : null;
  }

  onClick(e: MapMouseEvent): void {
    if (this.opts.drawMode !== 'dot' || this.busy) return;
    const snap = this.snapAt(e);
    const p: LngLat = snap?.point ?? lngLatOf(e);
    const last = this.points[this.points.length - 1];
    if (last) {
      const lp = this.ctx.map.project(last);
      if (Math.hypot(lp.x - e.point.x, lp.y - e.point.y) < DUPLICATE_PX) return;
    } else {
      this.ctx.store.getState().selectRoad(null);
    }
    this.points.push(p);
    this.snaps.push(snap);
    this.render();
  }

  onDoubleClick(e: MapMouseEvent): void {
    e.preventDefault();
    if (this.opts.drawMode === 'dot') void this.finish();
  }

  onMouseDown(e: MapMouseEvent): void {
    if (this.opts.drawMode !== 'freehand' || this.busy || e.originalEvent.button !== 0) return;
    const snap = this.snapAt(e);
    this.stroke = [snap?.point ?? lngLatOf(e)];
    this.snaps = [snap];
    this.ctx.store.getState().selectRoad(null);
  }

  onMouseMove(e: MapMouseEvent): void {
    this.hover = lngLatOf(e);
    this.hoverSnap = this.snapAt(e);
    if (this.stroke) {
      const last = this.ctx.map.project(this.stroke[this.stroke.length - 1]);
      if (Math.hypot(last.x - e.point.x, last.y - e.point.y) >= 3) this.stroke.push(this.hover);
    }
    this.render();
  }

  onMouseUp(e: MapMouseEvent): void {
    if (!this.stroke) return;
    const endSnap = this.snapAt(e);
    const raw = this.stroke;
    this.stroke = null;
    if (endSnap) raw[raw.length - 1] = endSnap.point;
    const props = createRoadProperties(this.ctx.store.getState().drawType, '', '', this.ctx.store.getState().toolOptions.dual);
    const proj = createLocalProjection(raw[0]);
    // Simplify hand jitter relative to the road's width, then smooth through the result.
    const simplified = simplify(raw.map(proj.toLocal), Math.max(1, props.width * 0.25)).map(proj.toLngLat);
    if (simplified.length < 2 || lineLength(simplified) < 3) {
      this.reset();
      return;
    }
    this.points = simplified;
    this.snaps = [this.snaps[0] ?? null, ...simplified.slice(1, -1).map(() => null), endSnap];
    void this.finish(true);
  }

  onMouseOut(): void {
    this.hover = null;
    this.render();
  }

  /**
   * Right-click while placing points takes back the last one (like Backspace);
   * with no points placed (e.g. just after finishing a road) it deselects.
   */
  onContextMenu(): void {
    if (!this.undoLastPoint()) clearSelection(this.ctx);
  }

  private undoLastPoint(): boolean {
    if (!this.points.length) return false;
    this.points.pop();
    this.snaps.pop();
    this.render();
    return true;
  }

  onKeyDown(e: KeyboardEvent): boolean {
    if (e.key === 'Enter') {
      void this.finish();
      return true;
    }
    if (e.key === 'Escape') {
      if (this.points.length || this.stroke) this.reset();
      else this.ctx.store.getState().setTool('select');
      return true;
    }
    if (e.key === 'Backspace' || e.key === 'Delete') return this.undoLastPoint();
    return false;
  }

  /** Commit the draft as a road (needs at least two points). */
  async finish(forceSmooth = false): Promise<void> {
    if (this.points.length < 2 || this.busy) {
      if (this.points.length < 2) this.reset();
      return;
    }
    this.busy = true;
    const points = this.points.slice();
    const startSnap = this.snaps[0] ?? null;
    const endSnap = this.snaps[this.snaps.length - 1] ?? null;
    this.reset();
    try {
      await finishNewRoad(this.ctx.map, { points, smooth: forceSmooth || this.opts.smooth, startSnap, endSnap });
    } finally {
      this.busy = false;
    }
  }

  private reset(): void {
    this.points = [];
    this.snaps = [];
    this.stroke = null;
    this.render();
  }

  private render(): void {
    const store = this.ctx.store.getState();
    const props = createRoadProperties(store.drawType, '', '', store.toolOptions.dual);
    const smooth = this.opts.drawMode === 'freehand' || this.opts.smooth;
    const features: GeoJSON.Feature[] = [];
    const pts = this.stroke ?? (this.hover && this.points.length ? [...this.points, this.hoverSnap?.point ?? this.hover] : this.points);
    if (pts.length >= 2) {
      features.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: this.stroke ? pts : roadCentreline(pts, smooth) },
        properties: { role: 'draft-line', width: props.width, colour: store.mapOptions.customRoadStyle === 'design' ? props.colour : '#facc15' },
      });
    }
    for (const p of this.points) features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: p }, properties: { role: 'draft-point' } });
    if (this.hoverSnap) features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: this.hoverSnap.point }, properties: { role: 'snap' } });
    this.ctx.setOverlay(features);
    const line = this.stroke ?? this.points;
    store.setDraft(line.length ? { pointCount: line.length, lengthMetres: lineLength(this.stroke ? line : roadCentreline(line, smooth)) } : null);
  }
}
