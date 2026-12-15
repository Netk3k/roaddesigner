/**
 * Connects the live traffic simulation to the map.
 *
 * The simulation runs in a Web Worker (src/sim/worker.ts) and never touches
 * the design document or the map's road layers: this controller only sends it
 * read-only copies of the document and the settings, and draws the vehicle
 * poses it streams back with one WebGL layer. Turning traffic off terminates
 * the worker and removes the layer, leaving the map exactly as it was.
 */
import type { Map as MlMap, VectorTileSource } from 'maplibre-gl';
import { OSM_VECTOR_SOURCE_ID } from '../../config/mapProviders';
import type { FromWorker, LonLatBox, ToWorker, TrafficSettings } from '../../sim/protocol';
import type { LngLat } from '../../core/types';
import { TRAFFIC_OFF, type AppState, type TrafficOptions, useAppStore } from '../../state/store';
import type { MapMouseEvent } from 'maplibre-gl';
import { DensityOverlay, addDensityLayers, applyDensityView, removeDensityLayers } from './densityLayer';
import { addEventLayers, removeEventLayers, roadNameAt, setEventMarkers } from './eventLayer';
import { osmLayerId, rdLayerId } from '../layers/network';
import { VEHICLE_LAYER_ID, VEHICLE_RAISED_LAYER_ID, VehicleLayer } from './vehicleLayer';
import { linesOnly, vehiclesShown } from './visibility';
import { keepInside } from './area';

/** Width of one z14 tile in degrees of longitude (the simulation's tile size). */
const TILE_DEG = 360 / 2 ** 14;
/** The simulated area spans at most / at least this many tiles each way. */
const MAX_TILES = 3.5;
/** …or up to this many while only density lines are on screen (no vehicles to draw). */
const MAX_TILES_LINES = 5;
const MIN_TILES = 1.5;
/** Grow the visible area by this fraction on each side before simulating it. */
const AREA_MARGIN = 0.3;
/** Below this zoom the view is too wide to follow with a new area. */
const FOLLOW_MIN_ZOOM = 11;
const STATUS_MS = 500;
/** How long a random incident stays in the list after it has cleared (ms). */
const AUTO_CLEAR_MS = 20000;
const MINOR_CLASSES = new Set(['minor', 'unclassified', 'residential', 'service', '']);

export class TrafficController {
  private worker: Worker | null = null;
  /** Vehicles at ground level (below the bridge decks). */
  private layer: VehicleLayer | null = null;
  /** Vehicles on bridges (above the decks). */
  private raised: VehicleLayer | null = null;
  private density: DensityOverlay | null = null;
  private area: LonLatBox | null = null;
  private unsubscribe: (() => void) | null = null;
  private lastStatus = 0;
  /** Random incidents waiting to leave the list. */
  private readonly autoClearing = new Set<string>();
  private moveTimer: ReturnType<typeof setTimeout> | null = null;
  private showingVehicles = false;

  constructor(private map: MlMap, private store = useAppStore, private onSignals: (lamps: Record<string, number> | null) => void = () => {}) {
    this.unsubscribe = store.subscribe((s, prev) => this.onState(s, prev));
    map.on('moveend', this.onMoveEnd);
    map.on('zoom', this.onZoom);
    if (store.getState().traffic.enabled) this.safeStart();
  }

  destroy(): void {
    this.unsubscribe?.();
    this.map.off('moveend', this.onMoveEnd);
    this.map.off('zoom', this.onZoom);
    this.stop(false);
  }

  /**
   * A click on the map while an event is waiting to be placed: place it there
   * (the map controller doesn't pass this click on to the design tools).
   */
  placeEvent(e: MapMouseEvent): void {
    const s = this.store.getState();
    const type = s.placingEvent;
    if (!type) return;
    const here = { at: [e.lngLat.lng, e.lngLat.lat] as LngLat, road: roadNameAt(this.map, e.point, s.history.present.roads) };
    // A scenario takes two clicks: where the journeys start, then where they end.
    if (type === 'scenario' && !s.placingFrom) { s.setPlacingFrom(here); return; }
    if (type === 'scenario') s.addTrafficEvent(type, s.placingFrom!.at, s.placingFrom!.road, here);
    else s.addTrafficEvent(type, here.at, here.road);
    s.setPlacingEvent(null);
  }

  /** The area currently being simulated, if any. */
  get simulatedArea(): LonLatBox | null {
    return this.area;
  }

  private onState(s: AppState, prev: AppState): void {
    if (s.traffic.enabled !== prev.traffic.enabled) {
      if (s.traffic.enabled) this.safeStart();
      else this.stop(true);
      return;
    }
    if (!this.worker) return;
    if (s.trafficView !== prev.trafficView) {
      applyDensityView(this.map, s.trafficView);
      this.layer?.setView(s.trafficView);
      this.raised?.setView(s.trafficView);
      this.onZoom();
      this.onMoveEnd();
    }
    if (s.traffic !== prev.traffic) this.post({ type: 'settings', settings: settingsOf(s.traffic) });
    if (s.events !== prev.events) this.post({ type: 'events', events: s.events });
    if (s.incidents !== prev.incidents) this.post({ type: 'incidents', settings: s.incidents });
    if (s.events !== prev.events || s.eventStatus !== prev.eventStatus || s.placingFrom !== prev.placingFrom) setEventMarkers(this.map, s.events, s.eventStatus, s.placingFrom?.at);
    if (s.history.present !== prev.history.present) this.post({ type: 'doc', doc: s.history.present });
  }

  /** Start (or restart) the simulation; a failure is reported, never thrown into the app. */
  private safeStart(): void {
    try {
      this.start(this.viewArea());
    } catch (e) {
      this.stop(false);
      this.setStatus({ ...TRAFFIC_OFF, state: 'error', message: `Live traffic could not start: ${(e as Error).message}` });
    }
  }

  private start(area: LonLatBox): void {
    this.stop(false);
    const template = (this.map.getSource(OSM_VECTOR_SOURCE_ID) as VectorTileSource | undefined)?.tiles?.[0];
    if (!template) {
      this.setStatus({ ...TRAFFIC_OFF, state: 'error', message: 'Road tiles are not available yet.' });
      return;
    }
    this.area = area;
    this.worker = new Worker(new URL('../../sim/worker.ts', import.meta.url), { type: 'module', name: 'traffic' });
    this.worker.onmessage = (e: MessageEvent<FromWorker>) => this.onMessage(e.data);
    this.worker.onerror = (e) => {
      this.setStatus({ ...TRAFFIC_OFF, state: 'error', message: e.message || 'The traffic simulation stopped unexpectedly.' });
    };
    // Density lines first, then vehicles above them; both under the labels.
    const s = this.store.getState();
    addDensityLayers(this.map, this.beforeId(), s.trafficView);
    this.density = new DensityOverlay(this.map);
    this.layer = new VehicleLayer('ground');
    this.layer.view = s.trafficView;
    this.map.addLayer(this.layer, this.bridgesId() ?? this.beforeId());
    this.raised = new VehicleLayer('raised');
    this.raised.view = s.trafficView;
    this.map.addLayer(this.raised, this.beforeId());
    addEventLayers(this.map);
    setEventMarkers(this.map, s.events, s.eventStatus, s.placingFrom?.at);
    this.setStatus({ ...TRAFFIC_OFF, state: 'loading' });
    this.post({ type: 'start', template, area, doc: s.history.present, settings: settingsOf(s.traffic) });
    this.post({ type: 'events', events: s.events });
    this.post({ type: 'incidents', settings: s.incidents });
    this.postViewport();
    this.showingVehicles = vehiclesShown(s.trafficView, this.map.getZoom());
    this.post({ type: 'view', vehicles: this.showingVehicles });
  }

  private stop(publish: boolean): void {
    if (this.moveTimer) clearTimeout(this.moveTimer);
    this.moveTimer = null;
    this.worker?.terminate();
    this.worker = null;
    for (const id of [VEHICLE_LAYER_ID, VEHICLE_RAISED_LAYER_ID]) if (this.map.getLayer(id)) this.map.removeLayer(id);
    this.layer = null;
    this.raised = null;
    removeDensityLayers(this.map);
    removeEventLayers(this.map);
    this.density = null;
    // Event clocks live in the worker: they start again when traffic does.
    this.store.getState().setEventStatus(null);
    if (this.store.getState().placingEvent) this.store.getState().setPlacingEvent(null);
    this.area = null;
    this.onSignals(null);
    if (publish) this.setStatus(TRAFFIC_OFF);
  }

  private post(m: ToWorker): void {
    this.worker?.postMessage(m);
  }

  private onMessage(m: FromWorker): void {
    if (m.type === 'frame') {
      this.layer?.setFrame(m);
      this.raised?.setFrame(m);
      const now = performance.now();
      if (now - this.lastStatus > STATUS_MS) {
        this.lastStatus = now;
        this.setStatus({ state: 'running', vehicles: m.stats.vehicles, time: m.stats.time, arrived: m.stats.arrived });
      }
    } else if (m.type === 'network') {
      this.density?.setLines(m.lines);
    } else if (m.type === 'density') {
      this.density?.setLevels(m.levels);
    } else if (m.type === 'events') {
      this.store.getState().setEventStatus(m.status);
      this.clearAutoEvents();
    } else if (m.type === 'signals') {
      this.onSignals(m.heads);
    } else if (m.type === 'incident') {
      const s = this.store.getState();
      const named = roadNameAt(this.map, this.map.project(m.at), s.history.present.roads);
      const road = named !== 'Road' ? named : m.roadClass === 'motorway' ? 'Motorway' : MINOR_CLASSES.has(m.roadClass) ? 'Local road' : `${m.roadClass[0].toUpperCase()}${m.roadClass.slice(1)} road`;
      s.addTrafficEvent(m.event, m.at, road, undefined, { ...m.def, auto: true });
    } else {
      if (m.area) this.area = m.area;
      const cur = this.store.getState().trafficStatus;
      this.setStatus({ ...cur, state: m.state, message: m.message });
    }
  }

  /**
   * Random incidents leave the list on their own: a while after they have
   * cleared (so the row can be seen saying so), or at once if they couldn't
   * be placed or failed.
   */
  private clearAutoEvents(): void {
    const s = this.store.getState();
    for (const e of s.events) {
      if (!e.auto || this.autoClearing.has(e.id)) continue;
      const state = s.eventStatus[e.id]?.state;
      if (state === 'unplaced' || state === 'failed') {
        s.removeTrafficEvent(e.id);
      } else if (state === 'done') {
        this.autoClearing.add(e.id);
        setTimeout(() => {
          this.autoClearing.delete(e.id);
          if (this.store.getState().events.some((x) => x.id === e.id)) this.store.getState().removeTrafficEvent(e.id);
        }, AUTO_CLEAR_MS);
      }
    }
  }

  private setStatus(status: AppState['trafficStatus']): void {
    this.store.getState().setTrafficStatus(status);
  }

  /** The lowest bridge layer: ground-level vehicles go below it, under the bridge decks. */
  private bridgesId(): string | undefined {
    return [osmLayerId('bridge', 'casing'), rdLayerId('bridge', 'casing')].find((id) => this.map.getLayer(id));
  }

  /**
   * Vehicles sit above every road (real and designed) but below names,
   * shields and the editing overlay. In this style the road stack ends where
   * the first symbol layer begins.
   */
  private beforeId(): string | undefined {
    return this.map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
  }

  /** Largest area (in tiles across) worth simulating for what is on screen now. */
  private maxTiles(): number {
    return linesOnly(this.store.getState().trafficView, this.map.getZoom()) ? MAX_TILES_LINES : MAX_TILES;
  }

  /** The visible area plus a margin, limited to a size the simulation can run smoothly. */
  private viewArea(): LonLatBox {
    const b = this.map.getBounds();
    const c = this.map.getCenter();
    const cos = Math.cos((c.lat * Math.PI) / 180);
    const max = this.maxTiles();
    const clamp = (span: number, tile: number) => Math.min(max * tile, Math.max(MIN_TILES * tile, span * (1 + 2 * AREA_MARGIN)));
    const w = clamp(b.getEast() - b.getWest(), TILE_DEG);
    const h = clamp(b.getNorth() - b.getSouth(), TILE_DEG * cos);
    const s = this.store.getState();
    const at = s.events.map((e) => s.eventStatus?.[e.id]?.at ?? e.at);
    return keepInside([c.lng, c.lat], w, h, at);
  }

  /** The part of the map in view and clear of the traffic panel, for random incidents. */
  private postViewport(): void {
    if (!this.worker) return;
    const canvas = this.map.getCanvas().getBoundingClientRect();
    const panel = document.querySelector('[data-testid=traffic-panel]')?.getBoundingClientRect();
    const w = canvas.width, h = canvas.height;
    const left = Math.max(w * 0.08, panel ? panel.right - canvas.left + 30 : 0);
    if (left > w * 0.8) return;
    const pts = [[left, h * 0.1], [w * 0.92, h * 0.1], [left, h * 0.9], [w * 0.92, h * 0.9]].map(([x, y]) => this.map.unproject([x, y]));
    const lng = pts.map((p) => p.lng), lat = pts.map((p) => p.lat);
    this.post({ type: 'viewport', box: [Math.min(...lng), Math.min(...lat), Math.max(...lng), Math.max(...lat)] });
  }

  /** Tell the worker when sprites appear or disappear, so it only builds poses that will be drawn. */
  private onZoom = (): void => {
    const show = vehiclesShown(this.store.getState().trafficView, this.map.getZoom());
    if (show === this.showingVehicles || !this.worker) return;
    this.showingVehicles = show;
    this.post({ type: 'view', vehicles: show });
  };

  /**
   * Follow the view: when the user pans out of the simulated area, move it;
   * when zooming in from a wide lines-only view, shrink it back to a size
   * that runs smoothly with vehicles on screen.
   */
  private onMoveEnd = (): void => {
    this.postViewport();
    if (!this.worker || !this.area || this.map.getZoom() < FOLLOW_MIN_ZOOM) return;
    const b = this.map.getBounds();
    const [w, s, e, n] = this.area;
    const covered = b.getWest() >= w && b.getEast() <= e && b.getSouth() >= s && b.getNorth() <= n;
    // The worker rounds the area out to whole tiles, so allow for that before shrinking.
    const tooBig = (e - w) / TILE_DEG > this.maxTiles() + 2;
    if (covered && !tooBig) return;
    if (this.moveTimer) clearTimeout(this.moveTimer);
    this.moveTimer = setTimeout(() => {
      this.moveTimer = null;
      if (!this.worker) return;
      // Move the simulated area; traffic inside both areas keeps driving.
      this.area = this.viewArea();
      this.post({ type: 'area', area: this.area });
    }, 600);
  };
}

function settingsOf(t: TrafficOptions): TrafficSettings {
  return { speed: t.speed, density: t.density, running: !t.paused };
}
