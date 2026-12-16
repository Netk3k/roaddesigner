import { create } from 'zustand';
import { commit, createHistory, redo, undo, type History } from '../core/history';
import { newId } from '../core/id';
import { ROAD_PRESETS, createRoadProperties, updateRoadProperties } from '../core/roadPresets';
import { DEFAULT_TRAFFIC_VIEW, SWITCH_ZOOM_RANGE, type TrafficView } from '../map/traffic/visibility';
import { INCIDENTS_OFF, type IncidentSettings } from '../sim/events/incidents';
import type { BreakdownOptions, ClosureOptions, CollisionOptions, EmergencyOptions, EventTiming, PursuitOptions, RoadworksOptions, ScenarioOptions, TrafficEventDef, TrafficEventStatus, TrafficEventType } from '../sim/events/types';
import {
  EMPTY_DOCUMENT, type Basemap, type DesignDocument, type Junction, type LngLat, type MapViewState, type OsmRoadAttributes, type Project,
  type Road, type RoadClass, type RoadProperties, type RoadTypeId,
} from '../core/types';

export type ToolId = 'select' | 'draw' | 'edit' | 'remove' | 'junction' | 'roundabout' | 'bridge';
export type DrawMode = 'dot' | 'freehand';
export type CrossingMode = 'bridge' | 'tunnel' | 'junction' | 'none';
export type RemoveMode = 'whole' | 'section' | 'brush';

export interface ToolOptions {
  drawMode: DrawMode;
  /** Dot-to-dot: smooth the corners between dots. */
  smooth: boolean;
  /** What happens where a new road crosses existing roads. */
  crossingMode: CrossingMode;
  /** Snap road ends onto existing roads and create junctions there. */
  snap: boolean;
  /** Give new major roads a road number that fits the local numbering. */
  autoNumber: boolean;
  removeMode: RemoveMode;
  /** Brush remover radius, metres. */
  brushRadius: number;
  /** New roads are dual carriageways (two parallel one-way carriageways). */
  dual: boolean;
  /** Roundabout tool: outer and island radius (m), and ground level or overhead (bridge level). */
  roundaboutRadius: number;
  roundaboutIsland: number;
  roundaboutOverhead: boolean;
  /** Roundabout tool: the ring's road class ('auto': that of the roads joining it). */
  roundaboutClass: RoadClass | 'auto';
  /** Roundabout tool: leave the middle open (overhead: the road beneath shows through) instead of a grass island. */
  roundaboutOpen: boolean;
}

export interface MapOptions {
  basemap: Basemap;
  showOsmRoads: boolean;
  /** Opacity of the OSM road overlay on satellite imagery (0–1). */
  osmRoadOpacity: number;
  showLabels: boolean;
  /** 'map': custom roads look exactly like real roads; 'design': per-road colours. */
  customRoadStyle: 'map' | 'design';
  /** UK lane markings on designed roads when zoomed right in. */
  laneMarkings: boolean;
  /** Hard shoulders, strips and central reserves of designed roads when zoomed right in. */
  roadBands: boolean;
}

/** Live traffic simulation controls. Runtime-only: never saved with a project. */
export interface TrafficOptions {
  enabled: boolean;
  paused: boolean;
  /** Simulated seconds per real second. */
  speed: number;
  /** Traffic density multiplier (1 = normal daytime traffic). */
  density: number;
}

export interface TrafficStatus {
  state: 'off' | 'loading' | 'building' | 'running' | 'error';
  message?: string;
  vehicles: number;
  /** Simulated seconds since the simulation started. */
  time: number;
  arrived: number;
}

const TRAFFIC_VIEW_KEY = 'roaddesigner.trafficView';

/** Display preferences are remembered between visits (not part of any project). */
function loadTrafficView(): TrafficView {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(TRAFFIC_VIEW_KEY) : null;
    if (!raw) return DEFAULT_TRAFFIC_VIEW;
    const v = { ...DEFAULT_TRAFFIC_VIEW, ...JSON.parse(raw) } as TrafficView;
    v.switchZoom = Math.min(SWITCH_ZOOM_RANGE[1], Math.max(SWITCH_ZOOM_RANGE[0], Number(v.switchZoom) || DEFAULT_TRAFFIC_VIEW.switchZoom));
    if (!['density', 'vehicles', 'both'].includes(v.show)) v.show = DEFAULT_TRAFFIC_VIEW.show;
    return v;
  } catch {
    return DEFAULT_TRAFFIC_VIEW;
  }
}

function saveTrafficView(v: TrafficView): void {
  try { localStorage.setItem(TRAFFIC_VIEW_KEY, JSON.stringify(v)); } catch { /* storage unavailable: keep in memory */ }
}

/** Options for the next event placed from the Events panel. */
export interface EventOptions {
  timing: EventTiming;
  breakdown: BreakdownOptions;
  collision: CollisionOptions;
  roadworks: RoadworksOptions;
  closure: ClosureOptions;
  emergency: EmergencyOptions;
  pursuit: PursuitOptions;
  scenario: Omit<ScenarioOptions, 'to' | 'toRoad'>;
}

export const TRAFFIC_OFF: TrafficStatus = { state: 'off', vehicles: 0, time: 0, arrived: 0 };

export interface DraftInfo {
  pointCount: number;
  lengthMetres: number;
}

export interface ProjectMeta {
  id: string;
  name: string;
  createdAt: string;
  savedAt: string | null;
}

export interface Notice {
  id: number;
  kind: 'info' | 'error';
  text: string;
}

/** A real-world road under a click: the OSM way, where it was clicked, and what it is. */
export interface SelectedOsm {
  osmId: number;
  at: LngLat;
  attributes: OsmRoadAttributes;
}

export interface AppState {
  history: History<DesignDocument>;
  /** Document as of the last save/load; dirty when it differs from present. */
  savedDocument: DesignDocument;
  project: ProjectMeta;
  selectedRoadId: string | null;
  selectedJunctionId: string | null;
  /** A real-world road picked with the select tool (to upgrade or remove it). */
  selectedOsm: SelectedOsm | null;
  tool: ToolId;
  drawType: RoadTypeId;
  toolOptions: ToolOptions;
  draft: DraftInfo | null;
  mapOptions: MapOptions;
  cursor: LngLat | null;
  view: MapViewState | null;
  notice: Notice | null;
  busy: string | null;
  traffic: TrafficOptions;
  trafficStatus: TrafficStatus;
  /** Traffic Visualisation settings: density lines, vehicles, zoom switching. */
  trafficView: TrafficView;
  /**
   * Traffic events (breakdowns, …). Runtime-only, like the traffic itself:
   * never part of the design document, never undone or saved.
   */
  events: TrafficEventDef[];
  /** Latest status of each event, by id, as the traffic worker reports it. */
  eventStatus: Record<string, TrafficEventStatus>;
  /** An event type waiting to be placed with the next click on the map. */
  placingEvent: TrafficEventType | null;
  /** Placing a scenario: its start, once clicked (the next click is the destination). */
  placingFrom: { at: LngLat; road: string } | null;
  /** Random incidents: whether events happen on their own, how often and which kinds. */
  incidents: IncidentSettings;
  eventOptions: EventOptions;

  setTool(tool: ToolId): void;
  setDrawType(type: RoadTypeId): void;
  setToolOptions(patch: Partial<ToolOptions>): void;
  setDraft(draft: DraftInfo | null): void;
  /** Apply any document change as one undoable step. */
  applyDoc(fn: (doc: DesignDocument) => DesignDocument, coalesceKey?: string): void;
  addRoad(controlPoints: LngLat[], type: RoadTypeId, patch?: Partial<RoadProperties>): string;
  updateRoad(id: string, patch: Partial<RoadProperties>, coalesceKey?: string): void;
  replaceRoad(road: Road, coalesceKey?: string): void;
  deleteRoad(id: string): void;
  selectRoad(id: string | null): void;
  selectJunction(id: string | null): void;
  selectOsm(pick: SelectedOsm | null): void;
  updateJunction(id: string, patch: Partial<Junction>, coalesceKey?: string): void;
  deleteJunction(id: string): void;
  undo(): void;
  redo(): void;
  setMapOptions(patch: Partial<MapOptions>): void;
  setProjectName(name: string): void;
  newProject(): void;
  loadProject(project: Project): void;
  markSaved(savedAt: string): void;
  setCursor(c: LngLat | null): void;
  setView(v: MapViewState): void;
  notify(text: string, kind?: Notice['kind']): void;
  setBusy(text: string | null): void;
  setTraffic(patch: Partial<TrafficOptions>): void;
  setTrafficStatus(status: TrafficStatus): void;
  setTrafficView(patch: Partial<TrafficView>): void;
  setPlacingEvent(type: TrafficEventType | null): void;
  setEventOptions(patch: Partial<EventOptions>): void;
  setPlacingFrom(from: { at: LngLat; road: string } | null): void;
  /** Add an event (a scenario also needs where its journeys end). */
  /** Adds an event with the panel's options (a scenario's destination in `to`; `extra` overrides, e.g. a random incident's). */
  addTrafficEvent(type: TrafficEventType, at: LngLat, road: string, to?: { at: LngLat; road: string }, extra?: Partial<TrafficEventDef>): string;
  setIncidents(patch: Partial<IncidentSettings>): void;
  updateTrafficEvent(id: string, patch: Partial<TrafficEventDef>): void;
  removeTrafficEvent(id: string): void;
  /** Remove every event that has cleared. */
  removeDoneEvents(): void;
  setEventStatus(list: TrafficEventStatus[] | null): void;
}

function freshProjectMeta(): ProjectMeta {
  return { id: newId('project'), name: 'Untitled project', createdAt: new Date().toISOString(), savedAt: null };
}

let noticeSeq = 0;

export const useAppStore = create<AppState>()((set, get) => {
  const edit = (fn: (doc: DesignDocument) => DesignDocument, coalesceKey?: string) => {
    const h = get().history;
    const next = fn(h.present);
    if (next !== h.present) set({ history: commit(h, next, coalesceKey) });
  };
  const keepSelectionValid = () => {
    const { selectedRoadId, selectedJunctionId, history } = get();
    if (selectedRoadId && !history.present.roads.some((r) => r.id === selectedRoadId)) set({ selectedRoadId: null });
    if (selectedJunctionId && !history.present.junctions.some((j) => j.id === selectedJunctionId)) set({ selectedJunctionId: null });
  };

  return {
    history: createHistory(EMPTY_DOCUMENT),
    savedDocument: EMPTY_DOCUMENT,
    project: freshProjectMeta(),
    selectedRoadId: null,
    selectedJunctionId: null,
    selectedOsm: null,
    tool: 'select',
    drawType: 'a-road',
    toolOptions: {
      drawMode: 'dot', smooth: true, crossingMode: 'bridge', snap: true, autoNumber: true,
      removeMode: 'whole', brushRadius: 15, dual: false,
      roundaboutRadius: 25, roundaboutIsland: 16, roundaboutOverhead: false, roundaboutClass: 'auto', roundaboutOpen: false,
    },
    draft: null,
    mapOptions: { basemap: 'streets', showOsmRoads: true, osmRoadOpacity: 0.35, showLabels: true, customRoadStyle: 'map', laneMarkings: true, roadBands: true },
    cursor: null,
    view: null,
    notice: null,
    busy: null,
    traffic: { enabled: false, paused: false, speed: 1, density: 0.8 },
    trafficStatus: TRAFFIC_OFF,
    trafficView: loadTrafficView(),
    events: [],
    eventStatus: {},
    placingEvent: null,
    placingFrom: null,
    incidents: INCIDENTS_OFF,
    eventOptions: { timing: 'realistic', breakdown: { where: 'auto' }, collision: { severity: 'minor', air: 'maybe' },
      roadworks: { lanes: 1, length: 250, control: 'lights', hours: null },
      closure: { which: 'both', reason: 'planned', hours: null }, emergency: { call: 'medical', air: false }, pursuit: { risk: 'medium', ending: 'any', air: 'maybe' },
      scenario: { vehicles: 'mixed', count: 25, rate: 6 } },

    setTool: (tool) => set({ tool, draft: null }),
    // Picking a road type also picks its usual carriageways (a motorway is dual).
    setDrawType: (drawType) => set({ drawType, toolOptions: { ...get().toolOptions, dual: ROAD_PRESETS[drawType].defaultDual } }),
    setToolOptions: (patch) => set({ toolOptions: { ...get().toolOptions, ...patch } }),
    setDraft: (draft) => set({ draft }),

    applyDoc: (fn, coalesceKey) => {
      edit(fn, coalesceKey);
      keepSelectionValid();
    },

    addRoad: (controlPoints, type, patch = {}) => {
      const id = newId('road');
      // Unnamed by default: like real unnamed roads, nothing is labelled until a name or number is given.
      const properties = { ...createRoadProperties(type), ...patch };
      const road: Road = { id, controlPoints, properties, structures: [] };
      edit((doc) => ({ ...doc, roads: [...doc.roads, road] }));
      set({ selectedRoadId: id, selectedJunctionId: null });
      return id;
    },

    updateRoad: (id, patch, coalesceKey) => {
      edit((doc) => {
        const idx = doc.roads.findIndex((r) => r.id === id);
        if (idx < 0) return doc;
        const road = doc.roads[idx];
        const roads = doc.roads.slice();
        roads[idx] = { ...road, properties: updateRoadProperties(road.properties, patch) };
        return { ...doc, roads };
      }, coalesceKey ? `${id}:${coalesceKey}` : undefined);
    },

    replaceRoad: (road, coalesceKey) => {
      edit((doc) => {
        const idx = doc.roads.findIndex((r) => r.id === road.id);
        if (idx < 0) return doc;
        const roads = doc.roads.slice();
        roads[idx] = road;
        return { ...doc, roads };
      }, coalesceKey);
    },

    deleteRoad: (id) => {
      edit((doc) => (doc.roads.some((r) => r.id === id) ? { ...doc, roads: doc.roads.filter((r) => r.id !== id) } : doc));
      keepSelectionValid();
    },

    selectRoad: (selectedRoadId) => set({ selectedRoadId, selectedJunctionId: null, selectedOsm: null }),
    selectJunction: (selectedJunctionId) => set({ selectedJunctionId, selectedRoadId: null, selectedOsm: null }),
    selectOsm: (selectedOsm) => set({ selectedOsm, selectedRoadId: null, selectedJunctionId: null }),

    updateJunction: (id, patch, coalesceKey) => {
      edit((doc) => {
        const idx = doc.junctions.findIndex((j) => j.id === id);
        if (idx < 0) return doc;
        const junctions = doc.junctions.slice();
        junctions[idx] = { ...junctions[idx], ...patch };
        return { ...doc, junctions };
      }, coalesceKey ? `${id}:${coalesceKey}` : undefined);
    },

    deleteJunction: (id) => {
      edit((doc) => ({ ...doc, junctions: doc.junctions.filter((j) => j.id !== id) }));
      keepSelectionValid();
    },

    undo: () => {
      set({ history: undo(get().history) });
      keepSelectionValid();
    },
    redo: () => {
      set({ history: redo(get().history) });
      keepSelectionValid();
    },

    setMapOptions: (patch) => set({ mapOptions: { ...get().mapOptions, ...patch } }),
    setProjectName: (name) => set({ project: { ...get().project, name } }),

    newProject: () =>
      set({
        history: createHistory(EMPTY_DOCUMENT),
        savedDocument: EMPTY_DOCUMENT,
        project: freshProjectMeta(),
        selectedRoadId: null,
        selectedJunctionId: null,
        selectedOsm: null,
        draft: null,
      }),

    loadProject: (p) =>
      set({
        history: createHistory(p.document),
        savedDocument: p.document,
        project: { id: p.id, name: p.name, createdAt: p.createdAt, savedAt: p.updatedAt },
        selectedRoadId: null,
        selectedJunctionId: null,
        selectedOsm: null,
        draft: null,
        mapOptions: p.basemap ? { ...get().mapOptions, basemap: p.basemap } : get().mapOptions,
      }),

    markSaved: (savedAt) => set({ savedDocument: get().history.present, project: { ...get().project, savedAt } }),
    setCursor: (cursor) => set({ cursor }),
    setView: (view) => set({ view }),
    notify: (text, kind = 'info') => set({ notice: { id: ++noticeSeq, kind, text } }),
    setBusy: (busy) => set({ busy }),
    setTraffic: (patch) => set({ traffic: { ...get().traffic, ...patch } }),
    setTrafficStatus: (trafficStatus) => set({ trafficStatus }),
    setPlacingEvent: (placingEvent) => set({ placingEvent, placingFrom: null }),
    setPlacingFrom: (placingFrom) => set({ placingFrom }),
    setIncidents: (patch) => set({ incidents: { ...get().incidents, ...patch } }),
    setEventOptions: (patch) => set({ eventOptions: { ...get().eventOptions, ...patch } }),
    addTrafficEvent: (type, at, road, to, extra) => {
      const { events, eventOptions } = get();
      const id = newId('event');
      const def: TrafficEventDef = {
        id, type, at, road, paused: false, timing: eventOptions.timing,
        number: events.reduce((m, e) => Math.max(m, e.number), 0) + 1,
        seed: Math.floor(Math.random() * 2 ** 31),
        ...(type === 'breakdown' ? { breakdown: { ...eventOptions.breakdown } } : {}),
        ...(type === 'collision' ? { collision: { ...eventOptions.collision } } : {}),
        ...(type === 'roadworks' ? { roadworks: { ...eventOptions.roadworks } } : {}),
        ...(type === 'closure' ? { closure: { ...eventOptions.closure } } : {}),
        ...(type === 'emergency' ? { emergency: { ...eventOptions.emergency } } : {}),
        ...(type === 'pursuit' ? { pursuit: { ...eventOptions.pursuit } } : {}),
        ...(type === 'scenario' ? { scenario: { ...eventOptions.scenario, to: to?.at ?? at, toRoad: to?.road ?? road } } : {}),
        ...extra,
      };
      set({ events: [...events, def] });
      return id;
    },
    updateTrafficEvent: (id, patch) => set({ events: get().events.map((e) => (e.id === id ? { ...e, ...patch } : e)) }),
    removeTrafficEvent: (id) => {
      const eventStatus = { ...get().eventStatus };
      delete eventStatus[id];
      set({ events: get().events.filter((e) => e.id !== id), eventStatus });
    },
    removeDoneEvents: () => {
      const st = get().eventStatus;
      const events = get().events.filter((e) => st[e.id]?.state !== 'done');
      set({ events, eventStatus: Object.fromEntries(events.filter((e) => st[e.id]).map((e) => [e.id, st[e.id]])) });
    },
    setEventStatus: (list) => set({ eventStatus: list ? Object.fromEntries(list.map((x) => [x.id, x])) : {} }),
    setTrafficView: (patch) => {
      const trafficView = { ...get().trafficView, ...patch };
      saveTrafficView(trafficView);
      set({ trafficView });
    },
  };
});

export const selectRoads = (s: AppState) => s.history.present.roads;
export const selectJunctions = (s: AppState) => s.history.present.junctions;
export const selectIsDirty = (s: AppState) => s.history.present !== s.savedDocument;
export const selectSelectedRoad = (s: AppState) =>
  s.selectedRoadId ? s.history.present.roads.find((r) => r.id === s.selectedRoadId) ?? null : null;
export const selectSelectedJunction = (s: AppState) =>
  s.selectedJunctionId ? s.history.present.junctions.find((j) => j.id === s.selectedJunctionId) ?? null : null;
