import type { Map as MlMap, MapMouseEvent } from 'maplibre-gl';
import type { DesignDocument, LngLat } from '../../core/types';
import type { useAppStore } from '../../state/store';
import type { OsmHit } from '../osm';

export type SnapKind = 'junction' | 'custom-end' | 'custom' | 'osm';

export interface SnapResult {
  kind: SnapKind;
  point: LngLat;
  /** Junction id, custom road id, or OSM way id (as string). */
  targetId: string;
  roadClass?: string;
  ref?: string;
  /** Snapped onto a dual road: the matching centreline point. */
  centre?: LngLat;
  /**
   * Snapped onto a dual road: 'both' (between the carriageways: a junction
   * across both, or the change from dual to single) or 'one' (on one
   * carriageway: joins only that one, left in / left out).
   */
  dualJoin?: 'both' | 'one';
  /** The road snapped to is a slip road. */
  ramp?: boolean;
  /** Snapped onto a real road: its centreline near the point, and half its drawn width (m). */
  osmLine?: LngLat[];
  osmHalfWidth?: number;
}

export interface ToolContext {
  map: MlMap;
  store: typeof useAppStore;
  doc(): DesignDocument;
  /** Designed road under a screen point. */
  hitTestRoad(point: { x: number; y: number }, tolerance?: number): string | null;
  hitTestJunction(point: { x: number; y: number }): string | null;
  hitTestOsm(point: { x: number; y: number }, tolerance?: number): OsmHit | null;
  /** Overlay index of a handle under the point (role + index), if any. */
  hitTestHandle(point: { x: number; y: number }): { role: string; index: number; id?: string } | null;
  snap(point: { x: number; y: number }, excludeRoadId?: string): SnapResult | null;
  setOverlay(features: GeoJSON.Feature[]): void;
  setCursor(cursor: string): void;
  /** Stop the map panning while a tool drags. */
  lockPan(locked: boolean): void;
}

/**
 * An interaction mode. MapController forwards map/keyboard events to the
 * active tool; tools never subscribe to map events themselves.
 */
export interface MapTool {
  readonly cursor: string;
  activate?(): void;
  deactivate?(): void;
  onClick?(e: MapMouseEvent): void;
  onDoubleClick?(e: MapMouseEvent): void;
  onMouseDown?(e: MapMouseEvent): void;
  onMouseMove?(e: MapMouseEvent): void;
  onMouseUp?(e: MapMouseEvent): void;
  onContextMenu?(e: MapMouseEvent): void;
  onMouseOut?(): void;
  /** Return true when the key was handled. */
  onKeyDown?(e: KeyboardEvent): boolean;
  /** Tool options or selection changed while the tool is active. */
  refresh?(): void;
}

export const lngLatOf = (e: MapMouseEvent): LngLat => [e.lngLat.lng, e.lngLat.lat];
