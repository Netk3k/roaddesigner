import { osmRoadWidth } from '../../core/osmRoadClasses';
import { reserveWidth } from '../../core/roadPresets';
import type { RoadProperties } from '../../core/types';
import type { RoadSpec } from './types';

/**
 * Real roads in the vector tiles have no lane counts or speed limits, so the
 * simulation uses typical UK values per road class.
 */
export const MPH = 0.44704;

/** Classes the traffic drives on. Paths, tracks, rail etc. are left out. */
export const DRIVABLE_CLASSES = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service']);

const OSM_SPEED_MPH: Record<string, number> = {
  motorway: 70, trunk: 60, primary: 50, secondary: 40, tertiary: 30, minor: 30, service: 15,
};

/** Lanes per direction for a real road. */
function osmLanes(cls: string, oneway: boolean, ramp: boolean): number {
  if (ramp) return 1;
  if (!oneway) return 1;
  if (cls === 'motorway') return 3;
  if (cls === 'trunk' || cls === 'primary') return 2;
  return 1;
}

export function osmSpec(props: Record<string, unknown>, refId: string): RoadSpec | null {
  const cls = String(props.class ?? '');
  if (!DRIVABLE_CLASSES.has(cls)) return null;
  // Car parks and private driveways aren't part of the through network.
  if (cls === 'service' && ['parking_aisle', 'driveway', 'drive-through'].includes(String(props.service ?? ''))) return null;
  if (props.access === 'no' || props.access === 'private') return null;
  const ramp = props.ramp === 1 || props.ramp === true;
  const ow = Number(props.oneway ?? 0);
  const oneway: 0 | 1 | -1 = ow === 1 ? 1 : ow === -1 ? -1 : 0;
  const width = osmRoadWidth(cls, { oneway: oneway !== 0, ramp });
  const lanesPerDir = osmLanes(cls, oneway !== 0, ramp);
  const perDirWidth = oneway !== 0 ? width : width / 2;
  const laneWidth = Math.min(3.65, perDirWidth / lanesPerDir);
  let mph = OSM_SPEED_MPH[cls] ?? 30;
  if (ramp) mph = Math.min(mph, 50);
  if (cls === 'trunk' && oneway !== 0) mph = 70; // dual-carriageway A roads
  return { source: 'osm', refId, roadClass: cls, ramp, oneway, dual: false, lanesPerDir, laneWidth, width, reserve: 0, speed: mph * MPH };
}

export function designSpec(p: RoadProperties, refId: string): RoadSpec {
  const dual = p.dual;
  const oneway: 0 | 1 = !dual && p.oneway ? 1 : 0;
  const lanesPerDir = dual || !p.oneway ? Math.max(1, Math.floor(p.lanes / 2)) : Math.max(1, p.lanes);
  const speed = p.speedUnit === 'mph' ? p.speedLimit * MPH : p.speedLimit / 3.6;
  return {
    source: 'design', refId, roadClass: p.roadClass, ramp: p.ramp, oneway, dual, lanesPerDir,
    laneWidth: p.laneWidth, width: p.width, reserve: dual ? reserveWidth(p) : 0, speed,
  };
}

/** Distance of each direction's carriageway centre from the road centreline (one-way roads: signed, + left). */
export function carriagewayOffset(s: RoadSpec): number {
  if (s.offF !== undefined) return s.offF;
  if (s.dual) return (s.reserve + (s.width - s.reserve) / 2) / 2;
  if (s.oneway !== 0) return 0;
  return s.width / 4;
}

/** The same against the line's direction (to its right). */
export const carriagewayOffsetBack = (s: RoadSpec): number => s.offB ?? carriagewayOffset(s);

/** Lanes against the line's direction. */
export const lanesBack = (s: RoadSpec): number => s.lanesBack ?? s.lanesPerDir;

/** The spec of a two-way line drawn the other way. */
export const reversedSpec = (s: RoadSpec): RoadSpec =>
  s.lanesBack === undefined && s.offB === undefined ? s
    : {
      ...s, lanesPerDir: lanesBack(s), lanesBack: s.lanesPerDir, offF: carriagewayOffsetBack(s), offB: carriagewayOffset(s),
      pocketF: s.pocketB, pocketB: s.pocketF,
    };

/** Half the paved width of the road, for junction sizes. */
export const halfWidth = (s: RoadSpec) => s.width / 2;

/** Ranking used for priority at junctions: higher class first, slip roads below their class. */
export function priorityRank(s: RoadSpec): number {
  const order = ['service', 'minor', 'tertiary', 'secondary', 'primary', 'trunk', 'motorway'];
  // Slip roads give way to the road they join, even one a class below
  // (a motorway slip joining a trunk road).
  return order.indexOf(s.roadClass) * 2 - (s.ramp ? 3 : 0);
}
