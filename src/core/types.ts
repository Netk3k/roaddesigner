/** WGS84 longitude/latitude pair, GeoJSON axis order. */
export type LngLat = [number, number];

export type RoadTypeId =
  | 'single-carriageway'
  | 'dual-carriageway'
  | 'motorway'
  | 'rural'
  | 'urban'
  | 'slip'
  | 'service';

export type SpeedUnit = 'mph' | 'km/h';

export interface RoadProperties {
  name: string;
  roadType: RoadTypeId;
  /** Total running lanes across all carriageways. */
  lanes: number;
  /** Width of one running lane, metres. */
  laneWidth: number;
  /** Extra paved width beyond running lanes (shoulders, strips), metres. */
  shoulderWidth: number;
  /** Central reserve width for divided roads, metres (0 = undivided). */
  medianWidth: number;
  /** Overall road width, metres. Derived unless widthMode is 'manual'. */
  width: number;
  widthMode: 'auto' | 'manual';
  speedLimit: number;
  speedUnit: SpeedUnit;
  /** CSS hex colour, e.g. "#4f7fd6". */
  colour: string;
  /** Smooth curve through the control points instead of straight segments. */
  curved: boolean;
}

export interface Road {
  id: string;
  /** Editable source geometry. The rendered centreline is derived from these. */
  controlPoints: LngLat[];
  properties: RoadProperties;
}

/** The editable, undoable part of a project. */
export interface DesignDocument {
  roads: Road[];
}

export interface MapViewState {
  center: LngLat;
  zoom: number;
  bearing: number;
  pitch: number;
}

export type Basemap = 'streets' | 'satellite';

export interface Project {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  view?: MapViewState;
  basemap?: Basemap;
  document: DesignDocument;
}
