import { ROAD_PRESETS, createRoadProperties, deriveWidth } from '../roadPresets';
import type { LngLat, Project, Road, RoadProperties, RoadTypeId } from '../types';

export const PROJECT_FORMAT = 'roaddesigner.project';
export const PROJECT_VERSION = 1;

/**
 * On-disk project format. Custom roads are stored as a GeoJSON
 * FeatureCollection whose LineStrings are the *control points*; this keeps the
 * file readable by any GIS tool while preserving editability.
 */
export interface ProjectFileV1 {
  format: typeof PROJECT_FORMAT;
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  view?: Project['view'];
  basemap?: Project['basemap'];
  roads: GeoJSON.FeatureCollection<GeoJSON.LineString, RoadProperties & { id: string }>;
}

export function serializeProject(project: Project): ProjectFileV1 {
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
      features: project.document.roads.map((r) => ({
        type: 'Feature',
        id: r.id,
        geometry: { type: 'LineString', coordinates: r.controlPoints.map((p) => [p[0], p[1]]) },
        properties: { id: r.id, ...r.properties },
      })),
    },
  };
}

export class ProjectFileError extends Error {}

export function parseProject(input: unknown): Project {
  const data = typeof input === 'string' ? safeJson(input) : input;
  if (!isObject(data) || data.format !== PROJECT_FORMAT) {
    throw new ProjectFileError('Not a RoadDesigner project file.');
  }
  if (data.version !== PROJECT_VERSION) {
    throw new ProjectFileError(`Unsupported project version ${String(data.version)}.`);
  }
  const fc = data.roads;
  if (!isObject(fc) || fc.type !== 'FeatureCollection' || !Array.isArray(fc.features)) {
    throw new ProjectFileError('Project has no valid roads collection.');
  }
  const roads: Road[] = fc.features.map((f: unknown, i: number) => parseRoadFeature(f, i));
  const now = new Date().toISOString();
  return {
    id: typeof data.id === 'string' ? data.id : `project_${Date.now()}`,
    name: typeof data.name === 'string' && data.name.trim() ? data.name : 'Untitled project',
    createdAt: typeof data.createdAt === 'string' ? data.createdAt : now,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : now,
    view: isValidView(data.view) ? data.view : undefined,
    basemap: data.basemap === 'satellite' || data.basemap === 'streets' ? data.basemap : undefined,
    document: { roads },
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
  const type: RoadTypeId = typeof props.roadType === 'string' && props.roadType in ROAD_PRESETS
    ? (props.roadType as RoadTypeId)
    : 'single-carriageway';
  const base = createRoadProperties(type);
  const merged: RoadProperties = {
    name: str(props.name, ''),
    roadType: type,
    lanes: num(props.lanes, base.lanes),
    laneWidth: num(props.laneWidth, base.laneWidth),
    shoulderWidth: num(props.shoulderWidth, base.shoulderWidth),
    medianWidth: num(props.medianWidth, base.medianWidth),
    width: num(props.width, base.width),
    widthMode: props.widthMode === 'manual' ? 'manual' : 'auto',
    speedLimit: num(props.speedLimit, base.speedLimit),
    speedUnit: props.speedUnit === 'km/h' ? 'km/h' : 'mph',
    colour: typeof props.colour === 'string' && /^#[0-9a-f]{6}$/i.test(props.colour) ? props.colour : base.colour,
    curved: typeof props.curved === 'boolean' ? props.curved : base.curved,
  };
  if (merged.widthMode === 'auto') merged.width = deriveWidth(merged);
  const id = typeof props.id === 'string' ? props.id : typeof f.id === 'string' ? f.id : `rd_import_${index}`;
  return { id, controlPoints: coords.map((c: number[]) => [c[0], c[1]] as LngLat), properties: merged };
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
  return Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1])
    && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;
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
