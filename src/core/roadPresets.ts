import type { RoadProperties, RoadTypeId } from './types';

export interface RoadPreset {
  id: RoadTypeId;
  label: string;
  description: string;
  defaults: Omit<RoadProperties, 'name' | 'roadType' | 'width' | 'widthMode'>;
}

/**
 * Presets loosely follow UK design standards (DMRB / Manual for Streets).
 * Widths are for the whole road as drawn by its centreline: a motorway or dual
 * carriageway preset covers both carriageways plus the central reserve.
 */
export const ROAD_PRESETS: Record<RoadTypeId, RoadPreset> = {
  'single-carriageway': {
    id: 'single-carriageway',
    label: 'Single carriageway',
    description: 'Two-way road, one lane each direction (S2)',
    defaults: { lanes: 2, laneWidth: 3.65, shoulderWidth: 1.0, medianWidth: 0, speedLimit: 60, speedUnit: 'mph', colour: '#d9a441', curved: false },
  },
  'dual-carriageway': {
    id: 'dual-carriageway',
    label: 'Dual carriageway',
    description: 'Two lanes each direction with central reserve (D2AP)',
    defaults: { lanes: 4, laneWidth: 3.65, shoulderWidth: 2.0, medianWidth: 2.5, speedLimit: 70, speedUnit: 'mph', colour: '#3f9b62', curved: false },
  },
  motorway: {
    id: 'motorway',
    label: 'Motorway',
    description: 'Three lanes each direction, hard shoulders (D3M)',
    defaults: { lanes: 6, laneWidth: 3.65, shoulderWidth: 6.6, medianWidth: 3.0, speedLimit: 70, speedUnit: 'mph', colour: '#3f72d6', curved: false },
  },
  rural: {
    id: 'rural',
    label: 'Rural road',
    description: 'Narrow two-way country road',
    defaults: { lanes: 2, laneWidth: 3.0, shoulderWidth: 0.5, medianWidth: 0, speedLimit: 60, speedUnit: 'mph', colour: '#a5814f', curved: true },
  },
  urban: {
    id: 'urban',
    label: 'Urban road',
    description: 'Two-way street in a built-up area',
    defaults: { lanes: 2, laneWidth: 3.25, shoulderWidth: 0, medianWidth: 0, speedLimit: 30, speedUnit: 'mph', colour: '#8b93a1', curved: false },
  },
  slip: {
    id: 'slip',
    label: 'Slip road',
    description: 'Single-lane on/off ramp with hard shoulder',
    defaults: { lanes: 1, laneWidth: 3.7, shoulderWidth: 4.3, medianWidth: 0, speedLimit: 50, speedUnit: 'mph', colour: '#5e8fe6', curved: true },
  },
  service: {
    id: 'service',
    label: 'Service road',
    description: 'Access / service road',
    defaults: { lanes: 2, laneWidth: 2.75, shoulderWidth: 0, medianWidth: 0, speedLimit: 20, speedUnit: 'mph', colour: '#a9adb3', curved: false },
  },
};

export const ROAD_TYPE_ORDER: RoadTypeId[] = [
  'motorway',
  'dual-carriageway',
  'single-carriageway',
  'rural',
  'urban',
  'slip',
  'service',
];

/** Overall width from the lane configuration, metres (rounded to 1 cm). */
export function deriveWidth(p: Pick<RoadProperties, 'lanes' | 'laneWidth' | 'shoulderWidth' | 'medianWidth'>): number {
  return Math.round((p.lanes * p.laneWidth + p.shoulderWidth + p.medianWidth) * 100) / 100;
}

export function createRoadProperties(type: RoadTypeId, name = ''): RoadProperties {
  const d = ROAD_PRESETS[type].defaults;
  return { ...d, name, roadType: type, width: deriveWidth(d), widthMode: 'auto' };
}

/**
 * Apply a partial change and keep derived values consistent:
 * - changing the road type re-applies that preset's lane configuration,
 * - lane changes recompute width unless width is set manually,
 * - setting width directly switches to manual width.
 */
export function updateRoadProperties(current: RoadProperties, patch: Partial<RoadProperties>): RoadProperties {
  if (patch.roadType && patch.roadType !== current.roadType) {
    const preset = createRoadProperties(patch.roadType, current.name);
    return { ...preset, ...withoutKeys(patch, ['roadType']), roadType: patch.roadType };
  }
  const next: RoadProperties = { ...current, ...patch };
  if ('width' in patch && !('widthMode' in patch)) next.widthMode = 'manual';
  if (next.widthMode === 'auto') next.width = deriveWidth(next);
  return next;
}

function withoutKeys<T extends object>(obj: T, keys: (keyof T)[]): Partial<T> {
  const out = { ...obj };
  for (const k of keys) delete out[k];
  return out;
}
