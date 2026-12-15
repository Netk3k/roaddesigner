import type { MapMouseEvent } from 'maplibre-gl';
import { createLocalProjection } from '../../core/geometry/projection';
import { cumulative, nearestOnLine, slice, type Interval } from '../../core/geometry/polyline';
import { roadGeometry } from '../../core/network/roadGeometry';
import { removeRoadIntervals } from '../../core/network/roadOps';
import type { LngLat } from '../../core/types';
import { brushRemove, removeOsmRoute, removeWholeOsmRoad } from '../designOps';
import { circlePolygon } from '../layers/overlay';
import { osmHitsAt, osmRoadsInBox, osmRouteBetween, type OsmHit } from '../osm';
import { lngLatOf, type MapTool, type ToolContext } from './types';

type SectionTarget =
  | { kind: 'custom'; roadId: string; along: number }
  | { kind: 'osm'; point: LngLat; hits: OsmHit[] };

/**
 * Remove designed AND real-world roads.
 *  Whole road: click a road.
 *  Section: click two points along a road; the part between them is removed
 *  (real roads are followed across the separate OSM ways they're made of).
 *  Brush: drag over roads; everything under the brush is removed. [ and ] resize.
 */
export class RemoveTool implements MapTool {
  readonly cursor = 'crosshair';
  private section: SectionTarget | null = null;
  private stroke: LngLat[] | null = null;
  private hoverFeatures: GeoJSON.Feature[] = [];
  private brushAt: LngLat | null = null;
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
    this.section = null;
    this.stroke = null;
    this.ctx.lockPan(false);
    this.ctx.map.doubleClickZoom.enable();
  }

  refresh(): void {
    this.ctx.lockPan(this.opts.removeMode === 'brush');
    if (this.opts.removeMode !== 'section') this.section = null;
    this.render();
  }

  async onClick(e: MapMouseEvent): Promise<void> {
    if (this.busy) return;
    const mode = this.opts.removeMode;
    if (mode === 'whole') await this.removeWhole(e);
    else if (mode === 'section') await this.sectionClick(e);
  }

  onMouseDown(e: MapMouseEvent): void {
    if (this.opts.removeMode !== 'brush' || this.busy || e.originalEvent.button !== 0) return;
    this.stroke = [lngLatOf(e)];
    this.render();
  }

  onMouseMove(e: MapMouseEvent): void {
    const p = lngLatOf(e);
    const mode = this.opts.removeMode;
    if (mode === 'brush') {
      this.brushAt = p;
      if (this.stroke) {
        const last = this.stroke[this.stroke.length - 1];
        const proj = createLocalProjection(last);
        const [dx, dy] = proj.toLocal(p);
        if (Math.hypot(dx, dy) >= this.opts.brushRadius / 3) this.stroke.push(p);
      }
    } else if (mode === 'section' && this.section) {
      this.hoverFeatures = this.sectionPreview(e);
    } else {
      this.hoverFeatures = this.wholePreview(e);
      this.ctx.setCursor(this.hoverFeatures.length ? 'pointer' : 'crosshair');
    }
    this.render();
  }

  async onMouseUp(): Promise<void> {
    if (!this.stroke) return;
    const centres = this.stroke;
    this.stroke = null;
    const r = this.opts.brushRadius;
    const map = this.ctx.map;
    const pts = centres.map((c) => map.project(c));
    const px = r * pixelsPerMetreAt(map);
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    const hits = osmRoadsInBox(map, [[Math.min(...xs) - px, Math.min(...ys) - px], [Math.max(...xs) + px, Math.max(...ys) + px]]);
    this.busy = true;
    this.ctx.store.getState().setBusy('Removing…');
    try {
      const n = await brushRemove(map, centres, r, hits);
      if (n) this.ctx.store.getState().notify(`Brush removed sections of ${n} road(s)`);
    } finally {
      this.busy = false;
      this.ctx.store.getState().setBusy(null);
      this.render();
    }
  }

  onMouseOut(): void {
    this.brushAt = null;
    this.hoverFeatures = [];
    this.render();
  }

  onKeyDown(e: KeyboardEvent): boolean {
    const s = this.ctx.store.getState();
    if (e.key === '[' || e.key === ']') {
      const r = this.opts.brushRadius;
      s.setToolOptions({ brushRadius: Math.max(2, Math.min(250, Math.round(e.key === ']' ? r * 1.25 + 1 : r / 1.25))) });
      return true;
    }
    if (e.key === 'Escape' && (this.section || this.stroke)) {
      this.section = null;
      this.stroke = null;
      this.hoverFeatures = [];
      this.render();
      return true;
    }
    return false;
  }

  // ---- whole road ---------------------------------------------------------

  private async removeWhole(e: MapMouseEvent): Promise<void> {
    const s = this.ctx.store.getState();
    const roadId = this.ctx.hitTestRoad(e.point);
    if (roadId) {
      s.deleteRoad(roadId);
      s.notify('Removed designed road');
      return;
    }
    const hit = this.ctx.hitTestOsm(e.point);
    if (!hit) return;
    this.busy = true;
    try {
      await removeWholeOsmRoad(this.ctx.map, hit, lngLatOf(e));
    } finally {
      this.busy = false;
      this.hoverFeatures = [];
      this.render();
    }
  }

  private wholePreview(e: MapMouseEvent): GeoJSON.Feature[] {
    const roadId = this.ctx.hitTestRoad(e.point);
    if (roadId) {
      const road = this.ctx.doc().roads.find((r) => r.id === roadId);
      if (road) return [line(roadGeometry(road).line, road.properties.width)];
    }
    const feats = this.ctx.map.queryRenderedFeatures([[e.point.x - 4, e.point.y - 4], [e.point.x + 4, e.point.y + 4]], {
      layers: ['osm-ground-fill', 'osm-bridge-fill', 'osm-tunnel-fill', 'rd-ground-fill', 'rd-bridge-fill', 'rd-tunnel-fill'],
    });
    const hit = this.ctx.hitTestOsm(e.point);
    if (!hit) return [];
    return feats
      .filter((f) => f.id === hit.osmId || f.properties?.osmId === hit.osmId)
      .map((f) => ({ type: 'Feature', geometry: f.geometry, properties: { role: 'remove-line', width: 8 } }) as GeoJSON.Feature);
  }

  // ---- section ---------------------------------------------------------------

  private async sectionClick(e: MapMouseEvent): Promise<void> {
    const s = this.ctx.store.getState();
    if (!this.section) {
      this.section = this.pickSectionTarget(e);
      if (!this.section) s.notify('Click on a road to start the section to remove.');
      this.render();
      return;
    }
    const t = this.section;
    this.section = null;
    this.hoverFeatures = [];
    if (t.kind === 'custom') {
      const end = this.alongOnRoad(t.roadId, lngLatOf(e));
      if (end == null) return this.render();
      const iv: Interval = [Math.min(t.along, end), Math.max(t.along, end)];
      if (iv[1] - iv[0] < 0.5) return this.render();
      const road = s.history.present.roads.find((r) => r.id === t.roadId);
      if (!road) return this.render();
      const pieces = removeRoadIntervals(road, [iv]);
      s.applyDoc((d) => {
        const idx = d.roads.findIndex((r) => r.id === road.id);
        const roads = d.roads.slice();
        roads.splice(idx, 1, ...pieces);
        return { ...d, roads };
      });
      s.notify(`Removed ${(iv[1] - iv[0]).toFixed(0)} m section`);
      return this.render();
    }
    const route = this.osmRoute(t, e);
    if (!route) {
      s.notify('Could not follow the road between those points – click both ends on the same road, with the whole section in view.', 'error');
      return this.render();
    }
    this.busy = true;
    s.setBusy('Removing section…');
    try {
      const n = await removeOsmRoute(this.ctx.map, route);
      const metres = route.reduce((sum, g) => sum + roadGeometryLength(g.points), 0);
      if (n) s.notify(`Removed ${metres.toFixed(0)} m of real road (${n} OSM way${n === 1 ? '' : 's'})`);
    } finally {
      this.busy = false;
      s.setBusy(null);
      this.render();
    }
  }

  private pickSectionTarget(e: MapMouseEvent): SectionTarget | null {
    const p = lngLatOf(e);
    const roadId = this.ctx.hitTestRoad(e.point);
    if (roadId) {
      const along = this.alongOnRoad(roadId, p);
      return along == null ? null : { kind: 'custom', roadId, along };
    }
    const hits = osmHitsAt(this.ctx.map, e.point);
    if (!hits.length) return null;
    return { kind: 'osm', point: this.snapToHits(e, hits) ?? p, hits };
  }

  /** The clicked point moved onto the centreline of the road under it. */
  private snapToHits(e: MapMouseEvent, hits: OsmHit[]): LngLat | null {
    const snap = this.ctx.snap(e.point);
    return snap && snap.kind === 'osm' && hits.some((h) => String(h.osmId) === snap.targetId) ? snap.point : null;
  }

  private osmRoute(t: Extract<SectionTarget, { kind: 'osm' }>, e: MapMouseEvent) {
    const hits = osmHitsAt(this.ctx.map, e.point);
    if (!hits.length) return null;
    // Prefer continuing along a way the section started on.
    hits.sort((a, b) => Number(t.hits.some((h) => h.osmId === b.osmId)) - Number(t.hits.some((h) => h.osmId === a.osmId)));
    return osmRouteBetween(this.ctx.map, t, { point: this.snapToHits(e, hits) ?? lngLatOf(e), hits });
  }

  private alongOnRoad(roadId: string, p: LngLat): number | null {
    const road = this.ctx.doc().roads.find((r) => r.id === roadId);
    if (!road) return null;
    const g = roadGeometry(road);
    return nearestOnLine(g.xy, g.proj.toLocal(p), g.cum).along;
  }

  private sectionPreview(e: MapMouseEvent): GeoJSON.Feature[] {
    const t = this.section!;
    if (t.kind === 'osm') {
      return (this.osmRoute(t, e) ?? []).map((g) => line(g.points, 10));
    }
    const road = this.ctx.doc().roads.find((r) => r.id === t.roadId);
    const end = this.alongOnRoad(t.roadId, lngLatOf(e));
    if (!road || end == null) return [];
    const g = roadGeometry(road);
    const a = Math.min(t.along, end), b = Math.max(t.along, end);
    if (b - a < 0.3) return [];
    return [line(slice(g.xy, a, b, g.cum).map(g.proj.toLngLat), road.properties.width + 2)];
  }

  // ---- overlay ---------------------------------------------------------------

  private render(): void {
    const features: GeoJSON.Feature[] = [...this.hoverFeatures];
    const r = this.opts.brushRadius;
    if (this.opts.removeMode === 'brush') {
      if (this.stroke && this.stroke.length) features.push(line(this.stroke.length > 1 ? this.stroke : [this.stroke[0], this.stroke[0]], r * 2));
      if (this.brushAt) features.push({ type: 'Feature', geometry: circlePolygon(this.brushAt, r), properties: { role: 'brush' } });
    }
    if (this.section) {
      const t = this.section;
      const start = t.kind === 'osm' ? t.point : (() => {
        const road = this.ctx.doc().roads.find((r) => r.id === t.roadId);
        if (!road) return null;
        const g = roadGeometry(road);
        return g.proj.toLngLat(slice(g.xy, t.along, t.along, g.cum)[0]);
      })();
      if (start) features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: start }, properties: { role: 'draft-point' } });
    }
    this.ctx.setOverlay(features);
  }
}

function roadGeometryLength(points: LngLat[]): number {
  const proj = createLocalProjection(points[0]);
  const c = cumulative(points.map(proj.toLocal));
  return c[c.length - 1];
}

function line(coords: LngLat[], width: number): GeoJSON.Feature {
  return { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { role: 'remove-line', width } };
}

function pixelsPerMetreAt(map: import('maplibre-gl').Map): number {
  const c = map.getCenter();
  return (512 * 2 ** map.getZoom()) / (40075016.686 * Math.cos((c.lat * Math.PI) / 180));
}
