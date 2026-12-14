import type { GeoJSONSource, MapMouseEvent } from 'maplibre-gl';
import { roadCentreline } from '../../core/geometry/curve';
import { lineLength } from '../../core/geometry/measure';
import { createRoadProperties } from '../../core/roadPresets';
import type { LngLat } from '../../core/types';
import { DRAFT_SOURCE, draftFeatures } from '../layers/draft';
import type { MapTool, ToolContext } from './types';

/** Clicks closer than this to the previous point (px) are ignored (double-click). */
const DUPLICATE_PX = 6;

/**
 * Draw a road by clicking control points.
 *   click: add point · double-click / Enter: finish · Backspace: remove last
 *   point · Escape: cancel. The draft is previewed at its real width.
 */
export class DrawRoadTool implements MapTool {
  readonly cursor = 'crosshair';
  private points: LngLat[] = [];
  private hover: LngLat | null = null;

  constructor(private ctx: ToolContext) {}

  activate(): void {
    this.ctx.map.doubleClickZoom.disable();
    this.reset();
  }

  deactivate(): void {
    this.reset();
    this.ctx.map.doubleClickZoom.enable();
  }

  refresh(): void {
    this.render();
  }

  onClick(e: MapMouseEvent): void {
    const p: LngLat = [e.lngLat.lng, e.lngLat.lat];
    const last = this.points[this.points.length - 1];
    if (last) {
      const lp = this.ctx.map.project(last);
      if (Math.hypot(lp.x - e.point.x, lp.y - e.point.y) < DUPLICATE_PX) return;
    } else {
      this.ctx.store.getState().selectRoad(null);
    }
    this.points.push(p);
    this.render();
  }

  onDoubleClick(e: MapMouseEvent): void {
    e.preventDefault();
    this.finish();
  }

  onMouseMove(e: MapMouseEvent): void {
    this.hover = [e.lngLat.lng, e.lngLat.lat];
    if (this.points.length) this.render();
  }

  onMouseOut(): void {
    this.hover = null;
    this.render();
  }

  onKeyDown(e: KeyboardEvent): boolean {
    if (e.key === 'Enter') {
      this.finish();
      return true;
    }
    if (e.key === 'Escape') {
      if (this.points.length) this.reset();
      else this.ctx.store.getState().setTool('select');
      return true;
    }
    if ((e.key === 'Backspace' || e.key === 'Delete') && this.points.length) {
      this.points.pop();
      this.render();
      return true;
    }
    return false;
  }

  /** Commit the draft as a road (needs at least two points). */
  finish(): void {
    if (this.points.length >= 2) {
      const store = this.ctx.store.getState();
      store.addRoad(this.points.slice(), store.drawType);
    }
    this.reset();
  }

  private reset(): void {
    this.points = [];
    this.render();
  }

  private render(): void {
    const store = this.ctx.store.getState();
    const props = createRoadProperties(store.drawType);
    const src = this.ctx.map.getSource<GeoJSONSource>(DRAFT_SOURCE);
    src?.setData(draftFeatures(this.points, this.points.length ? this.hover : null, props));
    store.setDraft(
      this.points.length
        ? { pointCount: this.points.length, lengthMetres: lineLength(roadCentreline(this.points, props.curved)) }
        : null,
    );
  }
}
