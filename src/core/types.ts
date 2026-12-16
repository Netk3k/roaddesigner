/** WGS84 longitude/latitude pair, GeoJSON axis order. */
export type LngLat = [number, number];

export type RoadTypeId =
  | 'motorway'
  | 'a-primary'
  | 'a-road'
  | 'b-road'
  | 'country'
  | 'slip'
  | 'link'
  | 'service';

/**
 * Map classification, using the same classes as OpenStreetMap/OpenMapTiles so
 * that custom roads are coloured and labelled exactly like real roads.
 */
export type RoadClass = 'motorway' | 'trunk' | 'primary' | 'secondary' | 'tertiary' | 'minor' | 'service';

export type SpeedUnit = 'mph' | 'km/h';

/**
 * Road-number plate, in UK traffic-sign colours: motorway (white on blue),
 * primary route (yellow on green), non-primary A / B road (black on white).
 * 'auto' picks one from the road number and class like the real map does.
 */
export type PlateStyle = 'auto' | 'motorway' | 'primary' | 'non-primary';

export interface RoadProperties {
  name: string;
  /** Road number, e.g. "M6", "A38", "B4144". Shown as a shield like real roads. */
  ref: string;
  roadType: RoadTypeId;
  roadClass: RoadClass;
  /** Link/slip road (drawn and labelled like an OSM ramp). */
  ramp: boolean;
  oneway: boolean;
  /**
   * Dual carriageway: drawn as two parallel one-way carriageways either side
   * of the centreline (left-hand traffic), separated by the central reserve.
   */
  dual: boolean;
  /** Road-number plate style. */
  plate: PlateStyle;
  /** Total running lanes across all carriageways. */
  lanes: number;
  /** Width of one running lane, metres. */
  laneWidth: number;
  /** Extra paved width beyond running lanes (shoulders, strips), metres. */
  shoulderWidth: number;
  /** Central reserve width between the carriageways of a dual road, metres. */
  medianWidth: number;
  /** Surface of the central reserve; unset = grass when it is 2.5 m or wider, else paved. */
  reserveSurface?: 'grass' | 'paved';
  /** Overall road width, metres. Derived unless widthMode is 'manual'. */
  width: number;
  widthMode: 'auto' | 'manual';
  speedLimit: number;
  speedUnit: SpeedUnit;
  /** CSS hex colour used in "design colours" display mode. */
  colour: string;
  /** Smooth curve through the control points instead of straight segments. */
  curved: boolean;
}

/** A bridge or tunnel section, as distances (m) along the rendered centreline. */
export interface StructureSpan {
  id: string;
  kind: 'bridge' | 'tunnel';
  from: number;
  to: number;
}

/**
 * A lane gained or dropped part-way along a road (a climbing lane, a lane
 * dropped at a junction), for one direction of travel.
 */
export interface LaneChange {
  id: string;
  /** Distance along the road (m, from its first point) where the taper starts, as that traffic meets it. */
  at: number;
  /** 'forward': traffic in the drawing direction (the left carriageway of a dual road); 'backward': against it. */
  dir: 'forward' | 'backward';
  /** +1: a lane is added; -1: a lane ends. */
  delta: 1 | -1;
  /** Where the lane is added or ends: beside the verge (nearside) or beside the centre / reserve (offside). */
  side: 'nearside' | 'offside';
  /** Length of the taper (m) over which the road widens or narrows. */
  taper: number;
}

export interface Road {
  id: string;
  /** Editable source geometry. The rendered centreline is derived from these. */
  controlPoints: LngLat[];
  properties: RoadProperties;
  structures: StructureSpan[];
  /** Lanes gained and dropped along the road (Phase 5); none when absent. */
  laneChanges?: LaneChange[];
  /**
   * A real road made editable ("upgraded"): the OSM way it replaces. The real
   * side roads that met it there keep meeting it.
   */
  upgradedFrom?: number;
  /**
   * Ends joined onto a real road (a slip road merging into it, say): that
   * road there, so the end is drawn under it and stops at its edge.
   */
  joins?: { start?: RealRoadJoin; end?: RealRoadJoin };
}

/** A real road where a designed road's end joins it. */
export interface RealRoadJoin {
  osmId: number;
  /** The real road's centreline near the join. */
  line: LngLat[];
  /** Half its drawn width (m). */
  halfWidth: number;
}

export type JunctionControl = 'priority' | 'signals' | 'roundabout' | 'mini-roundabout';

/** A real-world (OSM) road leaving a junction, captured when the junction is made. */
export interface OsmArm {
  id: string;
  osmId: number;
  /** Compass bearing in degrees (0 = north, clockwise) pointing away from the junction. */
  bearing: number;
  width: number;
  roadClass: string;
  /** Usable length of the arm (m) before it bends away or ends. */
  length: number;
  name?: string;
}

export interface Junction {
  id: string;
  name: string;
  position: LngLat;
  control: JunctionControl;
  /** Default kerb radius for every corner, metres. */
  cornerRadius: number;
  /** Per-corner overrides keyed by `${armA}|${armB}` (arms in anticlockwise order). */
  cornerRadii: Record<string, number>;
  /** Roundabout: inscribed circle radius and central island radius, metres. */
  roundaboutRadius: number;
  islandRadius: number;
  /** Draw give-way / stop lines on approaches (visible when zoomed right in). */
  markings: boolean;
  osmArms: OsmArm[];
  /** Arm ids excluded from the junction (they pass by without connecting). */
  excludedArms: string[];
  /**
   * Movements traffic may not make, as `${fromArm}>${toArm}` (arm ids as in
   * `junctionArms`): "no right turn", "no entry into …". Priority and signal
   * junctions only. Absent: every movement allowed.
   */
  bannedTurns?: string[];
  /**
   * Priority junctions: the main road (a single two-way carriageway through
   * it) widens into a ghost island, a hatched island in the middle with a
   * right-turn lane for each direction that can turn right here.
   */
  ghostIsland?: boolean;
  /** Traffic-light timings (signal junctions). Absent: the defaults (`DEFAULT_SIGNALS`). */
  signals?: SignalTimings;
  /**
   * Roundabout carried over the roads beneath at bridge level (a
   * grade-separated interchange): only roads that end at its ring join it.
   */
  overhead?: boolean;
  /** Roundabout: the class of road its ring is (colour, casing). Absent: that of its busiest arm. */
  ringClass?: RoadClass;
  /** Roundabout: 'open' leaves the middle open (an overhead one shows the road beneath); absent: a grass island. */
  island?: 'grass' | 'open';
}

export interface SignalTimings {
  /** 'opposite': opposite approaches get green together; 'each': one approach at a time. */
  phasing: 'opposite' | 'each';
  /** Green time of each approach, seconds, by arm id (a phase lasts as long as its longest green). */
  green: Record<string, number>;
  /** All-red time between phases, seconds (after 3 s of amber). */
  allRed: number;
}

/** Green 18 s, then 3 s amber and 2 s all-red: what every signal junction ran before timings could be edited. */
export const DEFAULT_GREEN = 18;
export const DEFAULT_SIGNALS: SignalTimings = { phasing: 'opposite', green: {}, allRed: 2 };
export const SIGNAL_AMBER = 3;
export const DEFAULT_ALL_RED = 2;
export const turnKey = (from: string, to: string) => `${from}>${to}`;

/** OpenMapTiles attributes copied from a real road so edits render identically. */
export interface OsmRoadAttributes {
  class: string;
  name?: string;
  ref?: string;
  oneway?: number;
  ramp?: number;
  brunnel?: string;
  layer?: number;
}

/**
 * A modification of a real-world road (OSM way). The original way is hidden
 * from the map tiles by its id and `remaining` is drawn in its place with the
 * same styling. An empty `remaining` means the whole road was removed.
 */
export interface OsmRoadEdit {
  osmId: number;
  attributes: OsmRoadAttributes;
  original: LngLat[][];
  remaining: LngLat[][];
}

/** The editable, undoable part of a project. */
export interface DesignDocument {
  roads: Road[];
  junctions: Junction[];
  osmEdits: OsmRoadEdit[];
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

export const EMPTY_DOCUMENT: DesignDocument = { roads: [], junctions: [], osmEdits: [] };
