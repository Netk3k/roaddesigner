import './maplibreSetup';
import * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource, Map as MlMap, MapMouseEvent } from 'maplibre-gl';
import { DEFAULT_VIEW } from '../config/mapProviders';
import type { LngLat, MapViewState, Road } from '../core/types';
import { selectSelectedRoad, useAppStore, type AppState, type ToolId } from '../state/store';
import {
  ROADS_SOURCE, ROAD_HIT_LAYERS, VERTICES_SOURCE, customRoadLayers, customRoadSources,
  roadsToFeatureCollection, updateCustomRoadScale, verticesToFeatureCollection,
} from './layers/customRoads';
import { draftLayers, draftSource, updateDraftScale } from './layers/draft';
import { applyOsmRoadAppearance, updateOsmRoadScale } from './layers/osmRoads';
import { latitudeScaleChanged } from './scale';
import { SATELLITE_LAYER, composeStyle, type ComposedStyle } from './style';
import { DeleteTool } from './tools/deleteTool';
import { DrawRoadTool } from './tools/drawRoadTool';
import { SelectTool } from './tools/selectTool';
import type { MapTool, ToolContext } from './tools/types';

const HIT_TOLERANCE_PX = 5;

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
    this.map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    this.map.addControl(new maplibregl.ScaleControl({ maxWidth: 160, unit: 'metric' }), 'bottom-left');

    await new Promise<void>((resolve) => this.map.once('load', () => resolve()));
    if (this.destroyed) return;

    customRoadSources(this.map);
    draftSource(this.map);
    for (const layer of [...customRoadLayers(this.scaleLatitude), ...draftLayers(this.scaleLatitude)]) {
      this.map.addLayer(layer);
    }

    const ctx: ToolContext = {
      map: this.map,
      store: this.store,
      hitTestRoad: (p) => this.hitTestRoad(p),
      setCursor: (c) => (this.map.getCanvas().style.cursor = c),
    };
    this.tools = { select: new SelectTool(ctx), draw: new DrawRoadTool(ctx), delete: new DeleteTool(ctx) };

    this.bindEvents();
    this.applyMapOptions(this.store.getState());
    this.syncRoads(this.store.getState());
    this.setTool(this.store.getState().tool);
    this.publishView();

    this.unsubscribe = this.store.subscribe((state, prev) => {
      if (state.mapOptions !== prev.mapOptions) this.applyMapOptions(state);
      if (state.history.present !== prev.history.present || state.selectedRoadId !== prev.selectedRoadId) {
        this.syncRoads(state);
      }
      if (state.tool !== prev.tool) this.setTool(state.tool);
      if (state.drawType !== prev.drawType) this.activeTool?.refresh?.();
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribe?.();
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

  fitRoads(roads: Road[]): void {
    const pts = roads.flatMap((r) => r.controlPoints);
    if (!pts.length) return;
    const b = new maplibregl.LngLatBounds(pts[0], pts[0]);
    for (const p of pts) b.extend(p);
    this.map.fitBounds(b, { padding: 80, maxZoom: 18, duration: 0 });
  }

  /** Finish the road being drawn (used by the UI "Finish" button). */
  finishDrawing(): void {
    const t = this.tools.draw as DrawRoadTool | undefined;
    t?.finish();
  }

  // ---- Internals ----------------------------------------------------------

  private bindEvents(): void {
    const m = this.map;
    m.on('click', (e) => this.activeTool?.onClick?.(e));
    m.on('dblclick', (e) => this.activeTool?.onDoubleClick?.(e));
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
    window.addEventListener('keydown', this.onKeyDown);
  }

  private onKeyDown = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (this.activeTool?.onKeyDown?.(e)) e.preventDefault();
  };

  private setTool(id: ToolId): void {
    this.activeTool?.deactivate?.();
    this.activeTool = this.tools[id] ?? this.tools.select ?? null;
    this.activeTool?.activate?.();
    this.map.getCanvas().style.cursor = this.activeTool?.cursor ?? '';
  }

  private hitTestRoad(p: { x: number; y: number }): string | null {
    const t = HIT_TOLERANCE_PX;
    const hits = this.map.queryRenderedFeatures(
      [[p.x - t, p.y - t], [p.x + t, p.y + t]],
      { layers: ROAD_HIT_LAYERS },
    );
    const id = hits[0]?.properties?.id;
    return typeof id === 'string' ? id : null;
  }

  private syncRoads(state: AppState): void {
    const roads = state.history.present.roads;
    this.map.getSource<GeoJSONSource>(ROADS_SOURCE)?.setData(roadsToFeatureCollection(roads, state.selectedRoadId));
    this.map.getSource<GeoJSONSource>(VERTICES_SOURCE)?.setData(verticesToFeatureCollection(selectSelectedRoad(state)));
  }

  private applyMapOptions(state: AppState): void {
    const { basemap, showOsmRoads, osmRoadOpacity, showLabels } = state.mapOptions;
    const vis = (on: boolean) => (on ? 'visible' : 'none');
    this.map.setLayoutProperty(SATELLITE_LAYER, 'visibility', vis(basemap === 'satellite'));
    for (const id of this.composed.streetLayerIds) this.map.setLayoutProperty(id, 'visibility', vis(basemap === 'streets'));
    for (const id of this.composed.labelLayerIds) this.map.setLayoutProperty(id, 'visibility', vis(showLabels));
    applyOsmRoadAppearance(this.map, basemap, showOsmRoads, osmRoadOpacity);
  }

  /** Keep metre→pixel conversion correct for the current latitude. */
  private refreshScale(): void {
    const lat = this.map.getCenter().lat;
    if (!latitudeScaleChanged(this.scaleLatitude, lat)) return;
    this.scaleLatitude = lat;
    updateOsmRoadScale(this.map, lat);
    updateCustomRoadScale(this.map, lat);
    updateDraftScale(this.map, lat);
  }

  private publishView(): void {
    this.store.getState().setView(this.getView());
  }
}
