import type { Map as MlMap, MapMouseEvent } from 'maplibre-gl';
import type { useAppStore } from '../../state/store';

export interface ToolContext {
  map: MlMap;
  store: typeof useAppStore;
  /** Custom road id under a screen point, if any. */
  hitTestRoad(point: { x: number; y: number }): string | null;
  setCursor(cursor: string): void;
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
  onMouseMove?(e: MapMouseEvent): void;
  onMouseOut?(): void;
  /** Return true when the key was handled. */
  onKeyDown?(e: KeyboardEvent): boolean;
  /** Called when the store changes the draw preset etc. while the tool is active. */
  refresh?(): void;
}
