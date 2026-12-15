import { mapColour } from './osmRoadClasses';
import type { RoadClass, RoadProperties, RoadTypeId } from './types';

type Layout = Pick<RoadProperties, 'lanes' | 'laneWidth' | 'shoulderWidth' | 'medianWidth' | 'speedLimit'>;

export interface RoadPreset {
  id: RoadTypeId;
  /** What gets placed, as it is called in the overview and properties. */
  label: string;
  description: string;
  defaults: Omit<RoadProperties, 'name' | 'ref' | 'roadType' | 'width' | 'widthMode' | 'colour' | 'dual' | keyof Layout>;
  /** Whether new roads of this type are dual carriageways unless chosen otherwise. */
  defaultDual: boolean;
  /** Cross-section as a single and (if it can be one) a dual carriageway. */
  single: Layout;
  dual?: Layout;
}

const base = { dual: false, plate: 'auto', ramp: false, oneway: false, speedUnit: 'mph', curved: true } as const;

/**
 * Road types are named after what is placed, as on UK maps and signs:
 * motorways (blue signs), primary-route A roads (green signs, OSM "trunk"),
 * other A roads, B roads, unclassified country roads, slip and service roads.
 * Any of the main types can be a single or a dual carriageway. Cross-sections
 * loosely follow DMRB (S2 / D2AP / D3M) and Manual for Streets; widths cover
 * the whole road, both carriageways and the central reserve.
 */
export const ROAD_PRESETS: Record<RoadTypeId, RoadPreset> = {
  motorway: {
    id: 'motorway', label: 'Motorway', description: 'Blue-sign M road, hard shoulders',
    defaults: { ...base, roadClass: 'motorway' }, defaultDual: true,
    single: { lanes: 2, laneWidth: 3.65, shoulderWidth: 3.3, medianWidth: 0, speedLimit: 70 },
    dual: { lanes: 6, laneWidth: 3.65, shoulderWidth: 6.6, medianWidth: 3.0, speedLimit: 70 },
  },
  'a-primary': {
    id: 'a-primary', label: 'A road – primary route', description: 'Green-sign A road (OSM trunk)',
    defaults: { ...base, roadClass: 'trunk' }, defaultDual: false,
    single: { lanes: 2, laneWidth: 3.65, shoulderWidth: 1.0, medianWidth: 0, speedLimit: 60 },
    dual: { lanes: 4, laneWidth: 3.65, shoulderWidth: 2.0, medianWidth: 2.5, speedLimit: 70 },
  },
  'a-road': {
    id: 'a-road', label: 'A road – non-primary', description: 'White-sign A road',
    defaults: { ...base, roadClass: 'primary' }, defaultDual: false,
    single: { lanes: 2, laneWidth: 3.65, shoulderWidth: 1.0, medianWidth: 0, speedLimit: 60 },
    dual: { lanes: 4, laneWidth: 3.65, shoulderWidth: 2.0, medianWidth: 2.5, speedLimit: 70 },
  },
  'b-road': {
    id: 'b-road', label: 'B road', description: 'Local B road',
    defaults: { ...base, roadClass: 'secondary' }, defaultDual: false,
    single: { lanes: 2, laneWidth: 3.0, shoulderWidth: 0.5, medianWidth: 0, speedLimit: 60 },
    dual: { lanes: 4, laneWidth: 3.5, shoulderWidth: 1.0, medianWidth: 2.0, speedLimit: 60 },
  },
  country: {
    id: 'country', label: 'Country road', description: 'Unclassified two-way road',
    defaults: { ...base, roadClass: 'minor' }, defaultDual: false,
    single: { lanes: 2, laneWidth: 2.75, shoulderWidth: 0, medianWidth: 0, speedLimit: 60 },
    dual: { lanes: 4, laneWidth: 3.0, shoulderWidth: 0.5, medianWidth: 1.5, speedLimit: 60 },
  },
  slip: {
    id: 'slip', label: 'Slip road', description: 'One-way link to or from a main road',
    defaults: { ...base, roadClass: 'motorway', ramp: true, oneway: true }, defaultDual: false,
    single: { lanes: 1, laneWidth: 3.7, shoulderWidth: 4.3, medianWidth: 0, speedLimit: 50 },
  },
  link: {
    id: 'link', label: 'Link road (one-way)', description: 'One-way connector: joins dual carriageways, crossovers, turning links',
    // Like a slip road it takes the class of the roads it joins and merges into a carriageway.
    defaults: { ...base, roadClass: 'primary', ramp: true, oneway: true }, defaultDual: false,
    single: { lanes: 1, laneWidth: 3.65, shoulderWidth: 1.0, medianWidth: 0, speedLimit: 40 },
  },
  service: {
    id: 'service', label: 'Service road', description: 'Access / service road',
    defaults: { ...base, roadClass: 'service' }, defaultDual: false,
    single: { lanes: 2, laneWidth: 2.75, shoulderWidth: 0, medianWidth: 0, speedLimit: 20 },
  },
};

export const ROAD_TYPE_ORDER: RoadTypeId[] = ['motorway', 'a-primary', 'a-road', 'b-road', 'country', 'slip', 'link', 'service'];

/** Road types of saved projects from before the types were renamed. */
export function migrateRoadType(id: unknown, roadClass?: unknown): RoadTypeId {
  if (typeof id === 'string' && id in ROAD_PRESETS) return id as RoadTypeId;
  switch (id) {
    case 'single-carriageway': return roadClass === 'trunk' ? 'a-primary' : 'a-road';
    case 'dual-carriageway': return roadClass === 'primary' ? 'a-road' : 'a-primary';
    case 'rural': return 'b-road';
    case 'urban': return 'country';
    default: return 'a-road';
  }
}

export const canBeDual = (type: RoadTypeId) => !!ROAD_PRESETS[type].dual;

/** Overall width from the lane configuration, metres (rounded to 1 cm). */
export function deriveWidth(p: Pick<RoadProperties, 'lanes' | 'laneWidth' | 'shoulderWidth' | 'medianWidth' | 'dual'>): number {
  return Math.round((p.lanes * p.laneWidth + p.shoulderWidth + (p.dual ? p.medianWidth : 0)) * 100) / 100;
}

/** Central reserve actually used (0 for a single carriageway). */
export const reserveWidth = (p: Pick<RoadProperties, 'dual' | 'medianWidth' | 'width'>): number =>
  p.dual ? Math.min(Math.max(p.medianWidth, 0), p.width * 0.6) : 0;

/** Width of one carriageway of a dual road, or of the whole road. */
export const carriagewayWidth = (p: Pick<RoadProperties, 'dual' | 'medianWidth' | 'width'>): number =>
  p.dual ? (p.width - reserveWidth(p)) / 2 : p.width;

/** Default central reserve when a road is made dual (DMRB: 2.5 m all-purpose, 3 m+ motorway). */
export const defaultReserve = (cls: RoadClass) => (cls === 'motorway' ? 3 : 2.5);

export function createRoadProperties(type: RoadTypeId, name = '', ref = '', dual?: boolean): RoadProperties {
  const preset = ROAD_PRESETS[type];
  const isDual = (dual ?? preset.defaultDual) && !!preset.dual;
  const layout = isDual ? preset.dual! : preset.single;
  const d = { ...preset.defaults, ...layout, dual: isDual };
  // Design colour starts as the class's map colour, so both display modes agree.
  return { ...d, colour: mapColour(d.roadClass), name, ref, roadType: type, width: deriveWidth(d), widthMode: 'auto' };
}

export const ROAD_CLASS_LABELS: Record<RoadClass, string> = {
  motorway: 'Motorway',
  trunk: 'A road – primary route',
  primary: 'A road – non-primary',
  secondary: 'B road',
  tertiary: 'C road / tertiary',
  minor: 'Country / minor road',
  service: 'Service road',
};

export const ROAD_CLASS_ORDER: RoadClass[] = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service'];

/**
 * Apply a partial change and keep derived values consistent:
 * - changing the road type re-applies that preset's lane configuration (the alignment stays),
 * - lane changes recompute width unless width is set manually,
 * - setting width directly switches to manual width.
 */
export function updateRoadProperties(current: RoadProperties, patch: Partial<RoadProperties>): RoadProperties {
  if (patch.roadType && patch.roadType !== current.roadType) {
    const preset = createRoadProperties(patch.roadType, current.name, current.ref, patch.dual ?? (ROAD_PRESETS[patch.roadType].defaultDual || current.dual));
    // The road keeps its alignment (an upgraded real road follows the real course exactly).
    return { ...preset, curved: current.curved, ...withoutKeys(patch, ['roadType']), roadType: patch.roadType };
  }
  const next: RoadProperties = { ...current, ...patch };
  if (patch.roadClass && !('colour' in patch) && current.colour.toLowerCase() === mapColour(current.roadClass)) {
    next.colour = mapColour(patch.roadClass);
  }
  if (patch.dual !== undefined && patch.dual !== current.dual) {
    // Switching carriageways takes the type's single / dual cross-section.
    const preset = ROAD_PRESETS[next.roadType];
    const layout = patch.dual ? preset.dual : preset.single;
    if (layout) Object.assign(next, withoutKeys(layout, ['speedLimit']));
    if (patch.dual) {
      if (!(next.medianWidth > 0)) next.medianWidth = defaultReserve(next.roadClass);
      if (next.lanes < 2) next.lanes = 2;
      if (next.lanes % 2) next.lanes += 1;
      next.oneway = false;
    }
  }
  if ('width' in patch && !('widthMode' in patch)) next.widthMode = 'manual';
  if (next.widthMode === 'auto') next.width = deriveWidth(next);
  return next;
}

function withoutKeys<T extends object>(obj: T, keys: (keyof T)[]): Partial<T> {
  const out = { ...obj };
  for (const k of keys) delete out[k];
  return out;
}
