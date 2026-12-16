import { ROAD_CLASS_ORDER, createRoadProperties, deriveWidth, migrateRoadType } from '../roadPresets';
import type {
  Junction, JunctionControl, LaneChange, LngLat, OsmArm, OsmRoadEdit, PlateStyle, Project, RealRoadJoin, Road, RoadClass, RoadProperties, RoadTypeId, StructureSpan,
} from '../types';
import { DEFAULT_SIGNALS } from '../types';

export const PROJECT_FORMAT = 'roaddesigner.project';
export const PROJECT_VERSION = 3;

/**
 * On-disk project format (v3; v2 added junctions and real-road edits, v3 dual
 * carriageways and number plates). Custom roads and junctions are GeoJSON
 * FeatureCollections (readable by any GIS tool); road LineStrings hold the
 * editable control points. Real-world road edits list the OSM way ids that are
 * hidden plus the geometry drawn in their place.
 */
export interface ProjectFileV2 {
  format: typeof PROJECT_FORMAT;
  version: 2 | 3;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  view?: Project['view'];
  basemap?: Project['basemap'];
  roads: GeoJSON.FeatureCollection<GeoJSON.LineString, RoadProperties & { id: string; structures: StructureSpan[]; laneChanges?: LaneChange[]; upgradedFrom?: number; joins?: Road['joins'] }>;
  junctions: GeoJSON.FeatureCollection<GeoJSON.Point, Omit<Junction, 'position'>>;
  osmEdits: OsmRoadEdit[];
}

export function serializeProject(project: Project): ProjectFileV2 {
  const d = project.document;
  return {
    format: PROJECT_FORMAT,
    version: PROJECT_VERSION,
    id: project.id,
    name: project.name,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    view: project.view,
    basemap: project.basemap,
    roads: {
      type: 'FeatureCollection',
      features: d.roads.map((r) => ({
        type: 'Feature',
        id: r.id,
        geometry: { type: 'LineString', coordinates: r.controlPoints.map((p) => [p[0], p[1]]) },
        properties: {
          id: r.id, ...r.properties, structures: r.structures,
          ...(r.laneChanges?.length ? { laneChanges: r.laneChanges } : {}),
          ...(r.upgradedFrom !== undefined ? { upgradedFrom: r.upgradedFrom } : {}),
          ...(r.joins ? { joins: r.joins } : {}),
        },
      })),
    },
    junctions: {
      type: 'FeatureCollection',
      features: d.junctions.map(({ position, ...rest }) => ({
        type: 'Feature',
        id: rest.id,
        geometry: { type: 'Point', coordinates: [position[0], position[1]] },
        properties: rest,
      })),
    },
    osmEdits: d.osmEdits,
  };
}

export class ProjectFileError extends Error {}

export function parseProject(input: unknown): Project {
  const data = typeof input === 'string' ? safeJson(input) : input;
  if (!isObject(data) || data.format !== PROJECT_FORMAT) throw new ProjectFileError('Not a RoadDesigner project file.');
  if (data.version !== 1 && data.version !== 2 && data.version !== 3) throw new ProjectFileError(`Unsupported project version ${String(data.version)}.`);
  const fc = data.roads;
  if (!isObject(fc) || fc.type !== 'FeatureCollection' || !Array.isArray(fc.features)) {
    throw new ProjectFileError('Project has no valid roads collection.');
  }
  const roads: Road[] = fc.features.map((f: unknown, i: number) => parseRoadFeature(f, i));
  const jfc = data.junctions;
  const junctions: Junction[] = isObject(jfc) && Array.isArray(jfc.features)
    ? jfc.features.map((f: unknown, i: number) => parseJunction(f, i))
    : [];
  const osmEdits: OsmRoadEdit[] = Array.isArray(data.osmEdits) ? data.osmEdits.map(parseOsmEdit) : [];
  const now = new Date().toISOString();
  return {
    id: typeof data.id === 'string' ? data.id : `project_${Date.now()}`,
    name: typeof data.name === 'string' && data.name.trim() ? data.name : 'Untitled project',
    createdAt: typeof data.createdAt === 'string' ? data.createdAt : now,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : now,
    view: isValidView(data.view) ? data.view : undefined,
    basemap: data.basemap === 'satellite' || data.basemap === 'streets' ? data.basemap : undefined,
    document: { roads, junctions, osmEdits },
  };
}

function parseRoadFeature(f: unknown, index: number): Road {
  if (!isObject(f) || !isObject(f.geometry) || f.geometry.type !== 'LineString') {
    throw new ProjectFileError(`Road #${index + 1} is not a LineString feature.`);
  }
  const coords = f.geometry.coordinates;
  if (!Array.isArray(coords) || coords.length < 2 || !coords.every(isLngLat)) {
    throw new ProjectFileError(`Road #${index + 1} has invalid coordinates.`);
  }
  const props = isObject(f.properties) ? f.properties : {};
  const type: RoadTypeId = migrateRoadType(props.roadType, props.roadClass);
  const base = createRoadProperties(type);
  const merged: RoadProperties = {
    name: str(props.name, ''),
    ref: str(props.ref, '').slice(0, 12),
    roadType: type,
    roadClass: ROAD_CLASS_ORDER.includes(props.roadClass as RoadClass) ? (props.roadClass as RoadClass) : base.roadClass,
    // Before v3 a dual carriageway was any road with a central reserve.
    dual: typeof props.dual === 'boolean' ? props.dual : num(props.medianWidth, base.medianWidth) > 0,
    plate: PLATES.includes(props.plate as PlateStyle) ? (props.plate as PlateStyle) : 'auto',
    ramp: typeof props.ramp === 'boolean' ? props.ramp : base.ramp,
    oneway: typeof props.oneway === 'boolean' ? props.oneway : base.oneway,
    lanes: num(props.lanes, base.lanes),
    laneWidth: num(props.laneWidth, base.laneWidth),
    shoulderWidth: num(props.shoulderWidth, base.shoulderWidth),
    medianWidth: num(props.medianWidth, base.medianWidth),
    ...(props.reserveSurface === 'grass' || props.reserveSurface === 'paved' ? { reserveSurface: props.reserveSurface } : {}),
    width: num(props.width, base.width),
    widthMode: props.widthMode === 'manual' ? 'manual' : 'auto',
    speedLimit: num(props.speedLimit, base.speedLimit),
    speedUnit: props.speedUnit === 'km/h' ? 'km/h' : 'mph',
    colour: typeof props.colour === 'string' && /^#[0-9a-f]{6}$/i.test(props.colour) ? props.colour : base.colour,
    // v1 projects stored straight roads explicitly; keep whatever was saved.
    curved: typeof props.curved === 'boolean' ? props.curved : base.curved,
  };
  if (merged.widthMode === 'auto') merged.width = deriveWidth(merged);
  const id = typeof props.id === 'string' ? props.id : typeof f.id === 'string' ? f.id : `rd_import_${index}`;
  const structures: StructureSpan[] = Array.isArray(props.structures)
    ? props.structures
        .filter((s: unknown) => isObject(s) && (s.kind === 'bridge' || s.kind === 'tunnel') && Number.isFinite(s.from) && Number.isFinite(s.to))
        .map((s: Record<string, unknown>, i: number) => ({ id: str(s.id, `span_${id}_${i}`), kind: s.kind as StructureSpan['kind'], from: s.from as number, to: s.to as number }))
    : [];
  const road: Road = { id, controlPoints: coords.map((c: number[]) => [c[0], c[1]] as LngLat), properties: merged, structures };
  const laneChanges = parseLaneChanges(props.laneChanges, id);
  if (laneChanges.length) road.laneChanges = laneChanges;
  if (typeof props.upgradedFrom === 'number' && Number.isFinite(props.upgradedFrom)) road.upgradedFrom = props.upgradedFrom;
  const joins = parseJoins(props.joins);
  if (joins) road.joins = joins;
  return road;
}

const PLATES: PlateStyle[] = ['auto', 'motorway', 'primary', 'non-primary'];
const CONTROLS: JunctionControl[] = ['priority', 'signals', 'roundabout', 'mini-roundabout'];

function parseJunction(f: unknown, index: number): Junction {
  if (!isObject(f) || !isObject(f.geometry) || f.geometry.type !== 'Point' || !isLngLat(f.geometry.coordinates)) {
    throw new ProjectFileError(`Junction #${index + 1} is not a valid Point feature.`);
  }
  const p = isObject(f.properties) ? f.properties : {};
  const c = f.geometry.coordinates as number[];
  return {
    id: str(p.id, `junction_${index}`),
    name: str(p.name, ''),
    position: [c[0], c[1]],
    control: CONTROLS.includes(p.control as JunctionControl) ? (p.control as JunctionControl) : 'priority',
    cornerRadius: num(p.cornerRadius, 8),
    cornerRadii: isObject(p.cornerRadii) ? Object.fromEntries(Object.entries(p.cornerRadii).filter(([, v]) => Number.isFinite(v))) as Record<string, number> : {},
    roundaboutRadius: num(p.roundaboutRadius, 18),
    islandRadius: num(p.islandRadius, 9),
    markings: typeof p.markings === 'boolean' ? p.markings : true,
    osmArms: Array.isArray(p.osmArms) ? (p.osmArms.filter(isObject) as OsmArm[]) : [],
    excludedArms: Array.isArray(p.excludedArms) ? p.excludedArms.filter((x: unknown) => typeof x === 'string') : [],
    ...parseJunctionRules(p),
  };
}

/** Prohibited turns and traffic-light timings (left out when absent, as in a new junction). */
function parseJunctionRules(p: Record<string, unknown>): Pick<Junction, 'bannedTurns' | 'signals' | 'overhead' | 'ringClass' | 'island' | 'ghostIsland'> {
  const out: Pick<Junction, 'bannedTurns' | 'signals' | 'overhead' | 'ringClass' | 'island' | 'ghostIsland'> = {};
  if (p.overhead === true) out.overhead = true;
  if (typeof p.ringClass === 'string' && (ROAD_CLASS_ORDER as string[]).includes(p.ringClass)) out.ringClass = p.ringClass as RoadClass;
  if (p.island === 'open' || p.island === 'grass') out.island = p.island;
  if (p.ghostIsland === true) out.ghostIsland = true;
  if (Array.isArray(p.bannedTurns)) {
    const turns = p.bannedTurns.filter((x: unknown): x is string => typeof x === 'string' && x.includes('>'));
    if (turns.length) out.bannedTurns = turns;
  }
  if (isObject(p.signals)) {
    const s = p.signals;
    const green = isObject(s.green)
      ? Object.fromEntries(Object.entries(s.green).filter(([, v]) => typeof v === 'number' && v >= 5 && v <= 90)) as Record<string, number>
      : {};
    out.signals = {
      phasing: s.phasing === 'each' ? 'each' : 'opposite',
      green,
      allRed: typeof s.allRed === 'number' && s.allRed >= 0 && s.allRed <= 8 ? s.allRed : DEFAULT_SIGNALS.allRed,
    };
  }
  return out;
}

function parseOsmEdit(e: unknown): OsmRoadEdit {
  if (!isObject(e) || !Number.isFinite(e.osmId) || !isObject(e.attributes)) throw new ProjectFileError('Invalid real-world road edit.');
  const lines = (v: unknown): LngLat[][] =>
    Array.isArray(v) ? v.filter((l) => Array.isArray(l) && l.every(isLngLat)).map((l) => l.map((c: number[]) => [c[0], c[1]] as LngLat)) : [];
  return { osmId: e.osmId as number, attributes: e.attributes as OsmRoadEdit['attributes'], original: lines(e.original), remaining: lines(e.remaining) };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProjectFileError('File is not valid JSON.');
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isObject(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function isLngLat(c: unknown): boolean {
  return Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;
}
function isValidView(v: unknown): v is Project['view'] {
  return isObject(v) && Array.isArray(v.center) && isLngLat(v.center) && Number.isFinite(v.zoom);
}
function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
function str(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : fallback;
}

/** Lane changes saved with a road (anything malformed is left out). */
function parseJoins(v: unknown): Road['joins'] | undefined {
  if (!isObject(v)) return undefined;
  const one = (j: unknown): RealRoadJoin | undefined => {
    if (!isObject(j) || !Array.isArray(j.line) || !Number.isFinite(j.halfWidth) || !Number.isFinite(j.osmId)) return undefined;
    const line = j.line.filter((p): p is LngLat => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => [p[0], p[1]] as LngLat);
    return line.length >= 2 ? { osmId: j.osmId as number, line, halfWidth: j.halfWidth as number } : undefined;
  };
  const start = one(v.start), end = one(v.end);
  return start || end ? { ...(start ? { start } : {}), ...(end ? { end } : {}) } : undefined;
}

function parseLaneChanges(v: unknown, roadId: string): LaneChange[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((c): c is Record<string, unknown> => isObject(c) && Number.isFinite(c.at) && Number.isFinite(c.taper) && (c.delta === 1 || c.delta === -1))
    .map((c, i) => ({
      id: str(c.id, `lane_${roadId}_${i}`),
      at: Math.max(0, c.at as number),
      dir: c.dir === 'backward' ? 'backward' : 'forward',
      delta: c.delta as 1 | -1,
      side: c.side === 'nearside' ? 'nearside' : 'offside',
      taper: Math.max(5, c.taper as number),
    }));
}
