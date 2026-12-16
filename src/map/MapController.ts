import './maplibreSetup';
import * as maplibregl from 'maplibre-gl';
import type { FilterSpecification, GeoJSONSource, Map as MlMap, MapGeoJSONFeature, MapMouseEvent } from 'maplibre-gl';
import { DEFAULT_VIEW } from '../config/mapProviders';
import { hiddenOsmIds } from '../core/network/osmEdits';
import { nearestOnLine } from '../core/geometry/polyline';
import { createLocalProjection, pixelsPerMetre } from '../core/geometry/projection';
import { isRoundabout } from '../core/network/junctionGeometry';
import { roadGeometry } from '../core/network/roadGeometry';
import { ROAD_PRESETS } from '../core/roadPresets';
import { osmRoadWidth } from '../core/osmRoadClasses';
import type { DesignDocument, LngLat, MapViewState, Road } from '../core/types';
import { useAppStore, type AppState, type ToolId } from '../state/store';
import {
  JUNCTION_FILL, JUNCTION_ISLAND, JUNCTION_ISLAND_BRIDGE, JUNCTION_RING, JUNCTION_RING_BRIDGE, JUNCTION_SOURCE, LABEL_SOURCE, MARKING_SOURCE, BAND_SOURCE, NETWORK_SOURCE, SELECTION_SOURCE, OSM_LAYER_BASE_FILTERS,
  OSM_TILE_ROAD_LAYERS, RD_FILL_LAYERS, applyNetworkAppearance, osmLayerId, updateNetworkScale, withHiddenIdsByZoom,
} from './layers/network';
import { OVERLAY_HANDLE_LAYERS, OVERLAY_SOURCE, overlayLayers, updateOverlayScale } from './layers/overlay';
import { DiffedSource } from './diffSource';
import { bandFeatures, junctionFeatures, labelFeatures, markingFeatures, networkFeatures, selectionFeatures } from './networkData';
import { collectRefs, editedLabels, hitTestOsmRoad, zoomedEdits, type ZoomedEdits } from './osm';
import { latitudeScaleChanged } from './scale';
import { PLATE_IMAGE_PREFIX, addPlateImage } from './plateImages';
import { PLATE_ORDER, type Plate } from '../core/network/plates';
import { SignalHeads } from './layers/signalHeads';
import { SATELLITE_LAYER, composeStyle, type ComposedStyle } from './style';
import { BridgeTool } from './tools/bridgeTool';
import { RoundaboutTool } from './tools/roundaboutTool';
import { DrawRoadTool } from './tools/drawRoadTool';
import { EditTool } from './tools/editTool';
import { JunctionTool } from './tools/junctionTool';
import { RemoveTool } from './tools/removeTool';
import { SelectTool } from './tools/selectTool';
import type { MapTool, SnapResult, ToolContext } from './tools/types';
import { TrafficController } from './traffic/TrafficController';

const HIT_TOLERANCE_PX = 5;
const NO_ZOOMED_EDITS: ZoomedEdits = { hidden: { transportation: {}, transportation_name: {} }, roads: [], labels: [] };
const SNAP_JUNCTION_PX = 14;
const SNAP_END_PX = 14;
const SNAP_LINE_PX = 10;
const OSM_SNAP_LAYERS = (['ground', 'bridge', 'tunnel'] as const).map((l) => osmLayerId(l, 'fill'));

type Pt = { x: number; y: number };

/** Nearest point to p on a screen-space polyline. */
function nearestOnScreenLine(p: Pt, line: Pt[]): { point: Pt; dist: number; t: number; seg: number } | null {
  let best: { point: Pt; dist: number; t: number; seg: number } | null = null;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const dx = b.x - a.x, dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
    const q = { x: a.x + dx * t, y: a.y + dy * t };
    const d = Math.hypot(q.x - p.x, q.y - p.y);
    if (!best || d < best.dist) best = { point: q, dist: d, t, seg: i - 1 };
  }
  return best;
}

function featureLines(f: MapGeoJSONFeature): LngLat[][] {
  const g = f.geometry;
  if (g.type === 'LineString') return [g.coordinates as LngLat[]];
  if (g.type === 'MultiLineString') return g.coordinates as LngLat[][];
  return [];
}

/**
 * Owns the MapLibre map. Syncs application state into map sources/layers and
 * routes user input to the active tool. React components talk to the map only
 * through this class, which keeps rendering swappable (e.g. Three.js later).
 */
export class MapController {
  map!: MlMap;
  private store = useAppStore;
  private composed!: ComposedStyle;
  private tools: Partial<Record<ToolId, MapTool>> = {};
  private activeTool: MapTool | null = null;
  private scaleLatitude = DEFAULT_VIEW.center[1];
  private unsubscribe: (() => void) | null = null;
  private destroyed = false;
  private traffic: TrafficController | null = null;
  private signalHeads: SignalHeads | null = null;
  private hiddenKey = '';
  private hiddenLabelKey = '';
  private editedLabelFeatures: GeoJSON.Feature[] = [];
  private editedLabelIds: number[] = [];
  private labelSeq = 0;
  private zoomed: ZoomedEdits = NO_ZOOMED_EDITS;
  private zoomedSeq = 0;
  private syncedEdits: DesignDocument['osmEdits'] | null = null;
  /** Design sources written by difference, so an edit only redraws what changed. */
  private networkSource!: DiffedSource;
  private labelSource!: DiffedSource;
  private junctionSource!: DiffedSource;
  private markingSource!: DiffedSource;
  private bandSource!: DiffedSource;

  async init(container: HTMLElement, initialView: MapViewState = DEFAULT_VIEW): Promise<void> {
    this.scaleLatitude = initialView.center[1];
    this.composed = await composeStyle(this.scaleLatitude);
    if (this.destroyed) return;

    this.map = new maplibregl.Map({
      container,
      style: this.composed.style,
      center: initialView.center,
      zoom: initialView.zoom,
      bearing: initialView.bearing,
      pitch: initialView.pitch,
      maxPitch: 70,
      attributionControl: { compact: false },
      hash: true, // keep the view in the URL so locations can be bookmarked and shared
    });
    this.networkSource = new DiffedSource(this.map, NETWORK_SOURCE);
    this.labelSource = new DiffedSource(this.map, LABEL_SOURCE);
    this.junctionSource = new DiffedSource(this.map, JUNCTION_SOURCE);
    this.markingSource = new DiffedSource(this.map, MARKING_SOURCE);
    this.bandSource = new DiffedSource(this.map, BAND_SOURCE);
    // Number plates are drawn locally; supply them as soon as a layer asks.
    this.map.setMissingStyleImageResolver((id) => {
      const plate = id.startsWith(PLATE_IMAGE_PREFIX) ? (id.slice(PLATE_IMAGE_PREFIX.length) as Plate) : null;
      if (plate && PLATE_ORDER.includes(plate)) addPlateImage(this.map, plate);
    });
    this.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    this.map.addControl(new maplibregl.ScaleControl({ maxWidth: 160, unit: 'metric' }), 'bottom-left');

    await new Promise<void>((resolve) => this.map.once('load', () => resolve()));
    if (this.destroyed) return;

    this.signalHeads = new SignalHeads(this.map);
    this.map.addSource(OVERLAY_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    for (const layer of overlayLayers(this.scaleLatitude)) this.map.addLayer(layer);

    const ctx: ToolContext = {
      map: this.map,
      store: this.store,
      doc: () => this.store.getState().history.present,
      hitTestRoad: (p, tol) => this.hitTestRoad(p, tol),
      hitTestJunction: (p) => this.hitTestJunction(p),
      hitTestOsm: (p, tol) => hitTestOsmRoad(this.map, p, tol),
      hitTestHandle: (p) => this.hitTestHandle(p),
      snap: (p, exclude) => this.snap(p, exclude),
      setOverlay: (f) => this.setOverlay(f),
      setCursor: (c) => { this.map.getCanvas().style.cursor = c; },
      lockPan: (locked) => (locked ? this.map.dragPan.disable() : this.map.dragPan.enable()),
    };
    this.tools = {
      select: new SelectTool(ctx),
      draw: new DrawRoadTool(ctx),
      edit: new EditTool(ctx),
      remove: new RemoveTool(ctx),
      junction: new JunctionTool(ctx),
      roundabout: new RoundaboutTool(ctx),
      bridge: new BridgeTool(ctx),
    };

    this.bindEvents();
    this.applyMapOptions(this.store.getState());
    this.syncDocument(this.store.getState());
    this.setTool(this.store.getState().tool);
    this.publishView();
    // Live traffic is a separate, optional feature: it reads the design but never edits it.
    this.traffic = new TrafficController(this.map, this.store, (lamps) => this.signalHeads?.setLamps(lamps));

    this.unsubscribe = this.store.subscribe((state, prev) => {
      if (state.mapOptions !== prev.mapOptions) this.applyMapOptions(state);
      const docChanged = state.history.present !== prev.history.present;
      if (docChanged || state.selectedRoadId !== prev.selectedRoadId) this.syncDocument(state, docChanged);
      if (state.placingEvent !== prev.placingEvent) {
        this.map.getCanvas().style.cursor = state.placingEvent ? 'crosshair' : this.activeTool?.cursor ?? '';
      }
      if (state.tool !== prev.tool) this.setTool(state.tool);
      else if (
        docChanged || state.drawType !== prev.drawType || state.toolOptions !== prev.toolOptions ||
        state.selectedRoadId !== prev.selectedRoadId || state.selectedJunctionId !== prev.selectedJunctionId ||
        state.selectedOsm !== prev.selectedOsm
      ) this.activeTool?.refresh?.();
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribe?.();
    this.traffic?.destroy();
    window.removeEventListener('keydown', this.onKeyDown);
    this.map?.remove();
  }

  // ---- Commands used by the UI -------------------------------------------

  getView(): MapViewState {
    const c = this.map.getCenter();
    return { center: [c.lng, c.lat], zoom: this.map.getZoom(), bearing: this.map.getBearing(), pitch: this.map.getPitch() };
  }

  jumpTo(view: MapViewState): void {
    this.map.jumpTo({ center: view.center, zoom: view.zoom, bearing: view.bearing, pitch: view.pitch });
  }

  flyTo(center: LngLat, zoom: number): void {
    this.map.flyTo({ center, zoom, essential: true });
  }

  fitBounds(bounds: [LngLat, LngLat], maxZoom = 18): void {
    this.map.fitBounds(bounds, { padding: 60, maxZoom, duration: 1200 });
  }

  fitRoads(roads: Road[], doc?: DesignDocument): void {
    const pts = [...roads.flatMap((r) => r.controlPoints), ...(doc?.junctions.map((j) => j.position) ?? [])];
    if (!pts.length) return;
    const b = new maplibregl.LngLatBounds(pts[0], pts[0]);
    for (const p of pts) b.extend(p);
    this.map.fitBounds(b, { padding: 80, maxZoom: 18, duration: 0 });
  }

  /** Finish the road being drawn (used by the UI "Finish" button). */
  finishDrawing(): void {
    void (this.tools.draw as DrawRoadTool | undefined)?.finish();
  }

  // ---- Internals ----------------------------------------------------------

  private bindEvents(): void {
    const m = this.map;
    // While a traffic event is being placed, the next click places it and the design tools see nothing.
    const placing = () => !!this.store.getState().placingEvent;
    m.on('click', (e) => (placing() ? this.traffic?.placeEvent(e) : this.activeTool?.onClick?.(e)));
    m.on('dblclick', (e) => { if (!placing()) this.activeTool?.onDoubleClick?.(e); });
    m.on('mousedown', (e) => { if (!placing()) this.activeTool?.onMouseDown?.(e); });
    m.on('mouseup', (e) => { if (!placing()) this.activeTool?.onMouseUp?.(e); });
    m.on('contextmenu', (e) => {
      if (this.activeTool?.onContextMenu) {
        e.preventDefault();
        this.activeTool.onContextMenu(e);
      }
    });
    m.on('mousemove', (e: MapMouseEvent) => {
      this.store.getState().setCursor([e.lngLat.lng, e.lngLat.lat]);
      this.activeTool?.onMouseMove?.(e);
    });
    m.on('mouseout', () => {
      this.store.getState().setCursor(null);
      this.activeTool?.onMouseOut?.();
    });
    m.on('moveend', () => {
      this.publishView();
      this.refreshScale();
    });
    // Learn local road numbers while the user browses (used for auto-numbering).
    m.on('idle', () => collectRefs(m));
    window.addEventListener('keydown', this.onKeyDown);
  }

  private onKeyDown = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape' && this.store.getState().placingEvent) { this.store.getState().setPlacingEvent(null); e.preventDefault(); return; }
    if (this.activeTool?.onKeyDown?.(e)) e.preventDefault();
  };

  private setTool(id: ToolId): void {
    this.activeTool?.deactivate?.();
    this.map.dragPan.enable();
    this.setOverlay([]);
    this.activeTool = this.tools[id] ?? this.tools.select ?? null;
    this.activeTool?.activate?.();
    this.map.getCanvas().style.cursor = this.activeTool?.cursor ?? '';
  }

  private setOverlay(features: GeoJSON.Feature[]): void {
    this.map.getSource<GeoJSONSource>(OVERLAY_SOURCE)?.setData({ type: 'FeatureCollection', features });
  }

  // ---- Hit testing & snapping --------------------------------------------

  private box(p: Pt, r: number): [[number, number], [number, number]] {
    return [[p.x - r, p.y - r], [p.x + r, p.y + r]];
  }

  private customRoadFeatures(p: Pt, r: number): MapGeoJSONFeature[] {
    return this.map
      .queryRenderedFeatures(this.box(p, r), { layers: RD_FILL_LAYERS })
      .filter((f) => f.properties?.kind === 'custom');
  }

  private hitTestRoad(p: Pt, tolerance = HIT_TOLERANCE_PX): string | null {
    // Prefer the topmost (bridge before ground before tunnel) and the closest.
    let best: { id: string; d: number } | null = null;
    for (const f of this.customRoadFeatures(p, tolerance)) {
      const id = f.properties?.id;
      if (typeof id !== 'string') continue;
      for (const line of featureLines(f)) {
        const n = nearestOnScreenLine(p, line.map((c) => this.map.project(c)));
        if (n && (!best || n.dist < best.d - 0.5)) best = { id, d: n.dist };
      }
    }
    return best?.id ?? null;
  }

  private hitTestJunction(p: Pt): string | null {
    const h = this.hitTestHandle(p);
    if (h?.role === 'junction' && h.id) return h.id;
    const f = this.map.queryRenderedFeatures([p.x, p.y], { layers: [JUNCTION_ISLAND_BRIDGE, JUNCTION_RING_BRIDGE, JUNCTION_ISLAND, JUNCTION_RING, JUNCTION_FILL] })[0];
    const id = f?.properties?.junctionId;
    return typeof id === 'string' ? id : null;
  }

  private hitTestHandle(p: Pt): { role: string; index: number; id?: string } | null {
    const f = this.map.queryRenderedFeatures(this.box(p, 6), { layers: OVERLAY_HANDLE_LAYERS })[0];
    if (!f) return null;
    const props = f.properties ?? {};
    return { role: String(props.role), index: Number(props.index ?? -1), id: typeof props.id === 'string' ? props.id : undefined };
  }

  /**
   * Where a road end placed at screen point p should attach: a junction, the
   * end of a designed road, the nearest point on a designed road, or the
   * nearest point on a real road (in that order of preference).
   */
  private snap(p: Pt, excludeRoadId?: string): SnapResult | null {
    const doc = this.store.getState().history.present;
    const at = (q: Pt): LngLat => {
      const ll = this.map.unproject([q.x, q.y]);
      return [ll.lng, ll.lat];
    };
    const dist = (ll: LngLat) => {
      const q = this.map.project(ll);
      return Math.hypot(q.x - p.x, q.y - p.y);
    };

    let bestJ: { id: string; d: number; pos: LngLat } | null = null;
    for (const j of doc.junctions) {
      const d = dist(j.position);
      if (d < SNAP_JUNCTION_PX && (!bestJ || d < bestJ.d)) bestJ = { id: j.id, d, pos: j.position };
      if (!isRoundabout(j) || bestJ?.id === j.id) continue;
      // Onto a roundabout's ring: the road ends just inside its outer edge, pointing at the centre.
      const local = createLocalProjection(j.position);
      const c = this.map.project(j.position), e = this.map.project(local.toLngLat([j.roundaboutRadius, 0]));
      const rPx = Math.hypot(e.x - c.x, e.y - c.y);
      if (d < rPx + SNAP_JUNCTION_PX && (!bestJ || d - rPx < bestJ.d)) {
        const v = local.toLocal(at(p));
        const len = Math.hypot(v[0], v[1]) || 1;
        const r = Math.max(0, j.roundaboutRadius - 1);
        bestJ = { id: j.id, d: Math.max(0, d - rPx), pos: local.toLngLat([(v[0] / len) * r, (v[1] / len) * r]) };
      }
    }
    if (bestJ) return { kind: 'junction', point: bestJ.pos, targetId: bestJ.id };

    let bestEnd: { road: Road; d: number; pos: LngLat } | null = null;
    for (const r of doc.roads) {
      if (r.id === excludeRoadId) continue;
      for (const end of [r.controlPoints[0], r.controlPoints[r.controlPoints.length - 1]]) {
        const d = dist(end);
        if (d < SNAP_END_PX && (!bestEnd || d < bestEnd.d)) bestEnd = { road: r, d, pos: end };
      }
    }
    if (bestEnd) {
      const pr = bestEnd.road.properties;
      return { kind: 'custom-end', point: bestEnd.pos, targetId: bestEnd.road.id, roadClass: pr.roadClass, ref: pr.ref || undefined };
    }

    let bestLine: { road: Road; d: number; q: Pt } | null = null;
    for (const f of this.customRoadFeatures(p, SNAP_LINE_PX)) {
      const id = f.properties?.id;
      const road = doc.roads.find((r) => r.id === id);
      if (!road || road.id === excludeRoadId) continue;
      for (const line of featureLines(f)) {
        const n = nearestOnScreenLine(p, line.map((c) => this.map.project(c)));
        if (n && n.dist <= SNAP_LINE_PX && (!bestLine || n.dist < bestLine.d)) bestLine = { road, d: n.dist, q: n.point };
      }
    }
    if (bestLine) {
      const pr = bestLine.road.properties;
      const point = at(bestLine.q);
      const dual = pr.dual ? this.dualPick(bestLine.road, at(p)) : null;
      // On a dual road, where the end goes says how it joins: between the
      // carriageways joins both (its point is the centreline); on one
      // carriageway joins only that one (its point stays on the carriageway).
      return {
        kind: 'custom', point: dual?.join === 'both' && !this.drawingSlip() ? dual.centre : point, centre: dual?.centre, dualJoin: dual?.join,
        targetId: bestLine.road.id, roadClass: pr.roadClass, ref: pr.ref || undefined, ramp: pr.ramp,
      };
    }
    // In the central reserve of a wide dual road, out of reach of either carriageway.
    for (const road of doc.roads) {
      if (!road.properties.dual || road.id === excludeRoadId) continue;
      const pick = this.dualPick(road, at(p));
      if (pick.join !== 'both' || pick.offsetPx > pick.reservePx) continue;
      const pr = road.properties;
      return { kind: 'custom', point: pick.centre, centre: pick.centre, dualJoin: 'both', targetId: road.id, roadClass: pr.roadClass, ref: pr.ref || undefined, ramp: pr.ramp };
    }

    // Real roads (tile features plus edited remainders of real roads).
    const feats = this.map.queryRenderedFeatures(this.box(p, SNAP_LINE_PX), { layers: [...OSM_SNAP_LAYERS, ...RD_FILL_LAYERS] });
    let bestOsm: { f: MapGeoJSONFeature; d: number; q: Pt; line: Pt[]; ll: LngLat[]; seg: number; t: number } | null = null;
    for (const f of feats) {
      if (f.source === NETWORK_SOURCE && (f.properties?.kind !== 'osm' || !f.properties?.osmId)) continue;
      for (const line of featureLines(f)) {
        const screen = line.map((c) => this.map.project(c));
        const n = nearestOnScreenLine(p, screen);
        if (n && n.dist <= SNAP_LINE_PX && (!bestOsm || n.dist < bestOsm.d)) bestOsm = { f, d: n.dist, q: n.point, line: screen, ll: line, seg: n.seg, t: n.t };
      }
    }
    if (!bestOsm) return null;
    // Snap to the real road's end or a vertex shared with another road (an
    // existing real junction) when close, so connections land where they should.
    let q = bestOsm.q;
    const verts = [bestOsm.line[bestOsm.seg], bestOsm.line[bestOsm.seg + 1]];
    for (const v of verts) if (Math.hypot(v.x - p.x, v.y - p.y) < 8) q = v;
    const props = bestOsm.f.properties ?? {};
    const osmId = bestOsm.f.source === NETWORK_SOURCE ? Number(props.osmId) : Number(bestOsm.f.id);
    return {
      kind: 'osm', point: at(q), targetId: String(osmId), roadClass: String(props.class), ramp: props.ramp === 1,
      ref: typeof props.ref === 'string' && props.ref ? props.ref : undefined,
      // (The real road's line near the point, so a road ending on it can be drawn under it.)
      osmLine: bestOsm.ll.slice(Math.max(0, bestOsm.seg - 20), bestOsm.seg + 22).map((c) => [c[0], c[1]] as LngLat),
      osmHalfWidth: osmRoadWidth(String(props.class), { oneway: !!props.oneway, ramp: props.ramp === 1 }) / 2,
    };
  }

  /** A slip road is being drawn (it merges into a carriageway, so it keeps the carriageway point). */
  private drawingSlip(): boolean {
    const st = this.store.getState();
    return st.tool === 'draw' && !!ROAD_PRESETS[st.drawType]?.defaults.ramp;
  }

  /**
   * Where a point lies across a dual road: in the central reserve (or on the
   * inner edge of a carriageway) means joining both carriageways; further out,
   * on one carriageway, means joining just that one. Zoomed out too far to
   * tell (the reserve a few pixels wide), it counts as joining both.
   */
  private dualPick(road: Road, ll: LngLat): { centre: LngLat; join: 'both' | 'one'; offsetPx: number; reservePx: number } {
    const g = roadGeometry(road);
    const n = nearestOnLine(g.xy, g.proj.toLocal(ll), g.cum);
    const ppm = pixelsPerMetre(this.map.getZoom(), ll[1]);
    const reservePx = (Math.max(0.5, road.properties.medianWidth / 2) + 1) * ppm;
    const offsetPx = n.offset * ppm;
    return { centre: g.proj.toLngLat(n.point), join: offsetPx <= Math.max(5, reservePx) ? 'both' : 'one', offsetPx, reservePx: Math.max(5, reservePx) };
  }

  // ---- Syncing state into the map ----------------------------------------

  private syncDocument(state: AppState, docChanged = true): void {
    const doc = state.history.present;
    if (doc.osmEdits !== this.syncedEdits) {
      this.syncedEdits = doc.osmEdits;
      if (!doc.osmEdits.length) this.zoomed = NO_ZOOMED_EDITS;
      this.updateZoomedEdits(doc);
    }
    this.map.getSource<GeoJSONSource>(SELECTION_SOURCE)?.setData(selectionFeatures(doc, state.selectedRoadId));
    if (!docChanged) return;
    this.writeNetwork(state);
    this.setLabels(doc);
    this.junctionSource.write(junctionFeatures(doc).features);
    this.markingSource.write(markingFeatures(doc).features);
    this.bandSource.write(bandFeatures(doc).features);
    this.signalHeads?.setDoc(doc);
    this.applyHiddenOsm();
  }

  private writeNetwork(state: AppState = this.store.getState()): void {
    const net = networkFeatures(state.history.present);
    net.features.push(...this.zoomed.roads);
    this.networkSource.write(net.features);
  }

  private writeLabels(doc: DesignDocument): void {
    this.labelSource.write([...labelFeatures(doc).features, ...this.editedLabelFeatures, ...this.zoomed.labels]);
  }

  private setLabels(doc: DesignDocument): void {
    this.writeLabels(doc);
    // Real-road labels follow real-road removals (needs tile data, so async).
    const seq = ++this.labelSeq;
    editedLabels(this.map, doc)
      .then((r) => {
        if (seq !== this.labelSeq || this.destroyed) return;
        this.editedLabelFeatures = r.features;
        this.editedLabelIds = r.hiddenIds;
        this.writeLabels(this.store.getState().history.present);
        this.applyHiddenLabels();
      })
      .catch(() => undefined);
  }

  /** Removed real roads stay removed when zooming out, where the map data merges roads differently. */
  private updateZoomedEdits(doc: DesignDocument): void {
    const seq = ++this.zoomedSeq;
    if (!doc.osmEdits.length) { this.applyHiddenOsm(); this.applyHiddenLabels(); return; }
    // A newer edit supersedes this one: stop its work early rather than finish it.
    zoomedEdits(this.map, doc, () => seq !== this.zoomedSeq || this.destroyed)
      .then((z) => {
        if (!z || seq !== this.zoomedSeq || this.destroyed) return;
        this.zoomed = z;
        this.writeNetwork();
        this.writeLabels(this.store.getState().history.present);
        this.applyHiddenOsm();
        this.applyHiddenLabels();
      })
      .catch(() => undefined);
  }

  /** Hide real roads that have been edited or removed; their remainders are drawn from the design. */
  private applyHiddenOsm(): void {
    const byZoom = { ...this.zoomed.hidden.transportation, 14: hiddenOsmIds(this.store.getState().history.present) };
    const key = JSON.stringify(byZoom);
    if (key === this.hiddenKey) return;
    this.hiddenKey = key;
    for (const id of OSM_TILE_ROAD_LAYERS) this.map.setFilter(id, withHiddenIdsByZoom(OSM_LAYER_BASE_FILTERS[id], byZoom));
    for (const l of this.composed.osmFeatureLayers) {
      if (l.sourceLayer === 'transportation' && this.map.getLayer(l.id)) {
        this.map.setFilter(l.id, withHiddenIdsByZoom(l.filter as FilterSpecification | undefined, byZoom));
      }
    }
  }

  private applyHiddenLabels(): void {
    const byZoom = { ...this.zoomed.hidden.transportation_name, 14: this.editedLabelIds };
    const key = JSON.stringify(byZoom);
    if (key === this.hiddenLabelKey) return;
    this.hiddenLabelKey = key;
    for (const l of this.composed.osmFeatureLayers) {
      if (l.sourceLayer === 'transportation_name' && this.map.getLayer(l.id)) {
        this.map.setFilter(l.id, withHiddenIdsByZoom(l.filter as FilterSpecification | undefined, byZoom));
      }
    }
  }

  private applyMapOptions(state: AppState): void {
    const { basemap, showOsmRoads, osmRoadOpacity, showLabels, customRoadStyle, laneMarkings, roadBands } = state.mapOptions;
    const vis = (on: boolean) => (on ? 'visible' : 'none');
    this.map.setLayoutProperty(SATELLITE_LAYER, 'visibility', vis(basemap === 'satellite'));
    for (const id of this.composed.streetLayerIds) this.map.setLayoutProperty(id, 'visibility', vis(basemap === 'streets'));
    for (const id of this.composed.labelLayerIds) this.map.setLayoutProperty(id, 'visibility', vis(showLabels));
    applyNetworkAppearance(this.map, { basemap, showOsmRoads, osmOpacity: osmRoadOpacity, customStyle: customRoadStyle, laneMarkings: laneMarkings !== false, roadBands: roadBands !== false });
  }

  /** Keep metre→pixel conversion correct for the current latitude. */
  private refreshScale(): void {
    const lat = this.map.getCenter().lat;
    if (!latitudeScaleChanged(this.scaleLatitude, lat)) return;
    this.scaleLatitude = lat;
    updateNetworkScale(this.map, lat);
    updateOverlayScale(this.map, lat);
  }

  private publishView(): void {
    this.store.getState().setView(this.getView());
  }
}
