/**
 * The road graph the traffic simulation drives on. Built from real roads in
 * the vector tiles and the roads in the design document; it is a read-only
 * derivative of both and never changes them.
 *
 * Coordinates are metres in a local tangent-plane projection around
 * `RoadGraph.origin` (x east, y north).
 */
export type XY = [number, number];

/** Attributes of one road, real or designed, as the simulation needs them. */
export interface RoadSpec {
  source: 'osm' | 'design';
  /** OSM feature id, or designed road id. */
  refId: string;
  roadClass: string;
  ramp: boolean;
  /** 1: one-way in drawing direction, -1: one-way against it, 0: two-way. */
  oneway: 0 | 1 | -1;
  /** Designed dual carriageway: two one-way carriageways either side of the centreline. */
  dual: boolean;
  /** Lanes in each direction of travel (for a one-way road: all its lanes). */
  lanesPerDir: number;
  /** A designed road whose directions differ (a lane gained or dropped in one): lanes against the line's direction. */
  lanesBack?: number;
  /** With lanesBack: how far each direction's carriageway centre is from the centreline (left of it, right of it). */
  offF?: number;
  offB?: number;
  laneWidth: number;
  /** Total paved width of the road (both carriageways and the reserve for a dual). */
  width: number;
  /** Central reserve width of a dual carriageway. */
  reserve: number;
  /** Speed limit, m/s. */
  speed: number;
  /** A ghost island's right-turn lane (the offside lane) for traffic along the line's direction, or against it. */
  pocketF?: boolean;
  pocketB?: boolean;
}

/** A road line before noding: a centreline and its attributes. */
export interface SourceLine {
  xy: XY[];
  spec: RoadSpec;
}

export type NodeControl =
  /** Two roads simply continue into each other. */
  | 'none'
  /** Give way: minor approaches yield to major ones. */
  | 'priority'
  | 'signals'
  /** A point on a roundabout's circulating carriageway where an arm joins. */
  | 'roundabout'
  /** Road end: vehicles enter or leave the simulation here. */
  | 'gateway';

export interface SimNode {
  id: number;
  xy: XY;
  control: NodeControl;
  /** Distance the approaching links stop short of the node (junction mouth). */
  radius: number;
  in: number[];
  out: number[];
  /** Designed junction this node came from. */
  junctionId?: string;
  /** Signals: groups of incoming links that get green together. */
  phases?: number[][];
  /** Signals: green seconds of each phase (default 18), and the all-red between phases (default 2). */
  greens?: number[];
  allRed?: number;
  /** Where a gateway lies on the edge of the simulated area. */
  boundary?: boolean;
}

/** A directed carriageway between two nodes, with lanes. */
export interface SimLink {
  id: number;
  edge: number;
  from: number;
  to: number;
  /** Centre line of the carriageway in the direction of travel. */
  line: XY[];
  cum: number[];
  length: number;
  lanes: number;
  laneWidth: number;
  /** Speed limit, m/s. */
  speed: number;
  spec: RoadSpec;
  /** Part of a designed roundabout's circulating carriageway. */
  ring?: boolean;
  /** Its offside lane is a right-turn lane (a ghost island): traffic carrying on keeps to the others. */
  pocket?: boolean;
  /** Connector paths leaving this link at its end node. */
  paths: number[];
  /** At a priority node: this approach gives way. */
  /** Into a designed signal junction: its drawn head, `${junctionId}|${armId}`. */
  signalHead?: string;
  yields: boolean;
  /**
   * Bridge and tunnel sections as flat [from, to, level] triples (metres along
   * the link; level 1 = on a bridge, −1 = in a tunnel). Absent: all at ground.
   */
  levels?: number[];
}

export type Turn = 'straight' | 'left' | 'right' | 'uturn';

/** A lane-to-lane connector through a node (the path a vehicle drives across a junction). */
export interface SimPath {
  id: number;
  node: number;
  from: number;
  fromLane: number;
  to: number;
  toLane: number;
  line: XY[];
  cum: number[];
  length: number;
  turn: Turn;
  /** Other paths at the node that cross or merge with this one. */
  conflicts: number[];
  /** Bridge (1) or tunnel (−1) when the path joins two links on the same structure. */
  level?: number;
}

export interface RoadGraph {
  /** Lon/lat of the local projection origin. */
  origin: [number, number];
  /** Area covered, local metres: [minX, minY, maxX, maxY]. */
  bounds: [number, number, number, number];
  nodes: SimNode[];
  links: SimLink[];
  paths: SimPath[];
}
