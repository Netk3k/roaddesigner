import { create } from 'zustand';
import { commit, createHistory, redo, undo, type History } from '../core/history';
import { newId } from '../core/id';
import { createRoadProperties, updateRoadProperties } from '../core/roadPresets';
import type { Basemap, DesignDocument, LngLat, MapViewState, Project, Road, RoadProperties, RoadTypeId } from '../core/types';

export type ToolId = 'select' | 'draw' | 'edit' | 'delete' | 'junction';

export interface MapOptions {
  basemap: Basemap;
  showOsmRoads: boolean;
  /** Opacity of the OSM road overlay on satellite imagery (0–1). */
  osmRoadOpacity: number;
  showLabels: boolean;
}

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

export interface AppState {
  history: History<DesignDocument>;
  /** Document as of the last save/load; dirty when it differs from present. */
  savedDocument: DesignDocument;
  project: ProjectMeta;
  selectedRoadId: string | null;
  tool: ToolId;
  drawType: RoadTypeId;
  draft: DraftInfo | null;
  mapOptions: MapOptions;
  cursor: LngLat | null;
  view: MapViewState | null;
  notice: Notice | null;

  setTool(tool: ToolId): void;
  setDrawType(type: RoadTypeId): void;
  setDraft(draft: DraftInfo | null): void;
  addRoad(controlPoints: LngLat[], type: RoadTypeId): string;
  updateRoad(id: string, patch: Partial<RoadProperties>, coalesceKey?: string): void;
  deleteRoad(id: string): void;
  selectRoad(id: string | null): void;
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
}

const EMPTY_DOC: DesignDocument = { roads: [] };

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
    const { selectedRoadId, history } = get();
    if (selectedRoadId && !history.present.roads.some((r) => r.id === selectedRoadId)) set({ selectedRoadId: null });
  };

  return {
    history: createHistory(EMPTY_DOC),
    savedDocument: EMPTY_DOC,
    project: freshProjectMeta(),
    selectedRoadId: null,
    tool: 'select',
    drawType: 'single-carriageway',
    draft: null,
    mapOptions: { basemap: 'streets', showOsmRoads: true, osmRoadOpacity: 0.35, showLabels: true },
    cursor: null,
    view: null,
    notice: null,

    setTool: (tool) => set({ tool, draft: null }),
    setDrawType: (drawType) => set({ drawType }),
    setDraft: (draft) => set({ draft }),

    addRoad: (controlPoints, type) => {
      const id = newId('road');
      const count = get().history.present.roads.length + 1;
      const road: Road = { id, controlPoints, properties: createRoadProperties(type, `Road ${count}`) };
      edit((doc) => ({ roads: [...doc.roads, road] }));
      set({ selectedRoadId: id });
      return id;
    },

    updateRoad: (id, patch, coalesceKey) => {
      edit((doc) => {
        const idx = doc.roads.findIndex((r) => r.id === id);
        if (idx < 0) return doc;
        const road = doc.roads[idx];
        const properties = updateRoadProperties(road.properties, patch);
        const roads = doc.roads.slice();
        roads[idx] = { ...road, properties };
        return { roads };
      }, coalesceKey ? `${id}:${coalesceKey}` : undefined);
    },

    deleteRoad: (id) => {
      edit((doc) => (doc.roads.some((r) => r.id === id) ? { roads: doc.roads.filter((r) => r.id !== id) } : doc));
      keepSelectionValid();
    },

    selectRoad: (selectedRoadId) => set({ selectedRoadId }),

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
        history: createHistory(EMPTY_DOC),
        savedDocument: EMPTY_DOC,
        project: freshProjectMeta(),
        selectedRoadId: null,
        draft: null,
      }),

    loadProject: (p) =>
      set({
        history: createHistory(p.document),
        savedDocument: p.document,
        project: { id: p.id, name: p.name, createdAt: p.createdAt, savedAt: p.updatedAt },
        selectedRoadId: null,
        draft: null,
        mapOptions: p.basemap ? { ...get().mapOptions, basemap: p.basemap } : get().mapOptions,
      }),

    markSaved: (savedAt) => set({ savedDocument: get().history.present, project: { ...get().project, savedAt } }),
    setCursor: (cursor) => set({ cursor }),
    setView: (view) => set({ view }),
    notify: (text, kind = 'info') => set({ notice: { id: ++noticeSeq, kind, text } }),
  };
});

export const selectRoads = (s: AppState) => s.history.present.roads;
export const selectIsDirty = (s: AppState) => s.history.present !== s.savedDocument;
export const selectSelectedRoad = (s: AppState) =>
  s.selectedRoadId ? s.history.present.roads.find((r) => r.id === s.selectedRoadId) ?? null : null;
