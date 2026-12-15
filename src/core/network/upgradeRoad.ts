import { createLocalProjection } from '../geometry/projection';
import { simplify } from '../geometry/polyline';
import { newId } from '../id';
import { mapColour } from '../osmRoadClasses';
import { ROAD_CLASS_ORDER, ROAD_PRESETS, createRoadProperties, deriveWidth } from '../roadPresets';
import type { DesignDocument, LngLat, OsmRoadAttributes, Road, RoadClass, RoadTypeId } from '../types';
import { createOsmEdit, upsertOsmEdit } from './osmEdits';

/** The road type a real road of this class is drawn as. */
export function roadTypeForOsm(a: Pick<OsmRoadAttributes, 'class' | 'ramp'>): RoadTypeId {
  if (a.ramp === 1) return a.class === 'motorway' ? 'slip' : 'link';
  switch (a.class) {
    case 'motorway': return 'motorway';
    case 'trunk': return 'a-primary';
    case 'primary': return 'a-road';
    case 'secondary': return 'b-road';
    case 'service': return 'service';
    default: return 'country';
  }
}

/**
 * A real road (one line of an OSM way) as a designed road with the same
 * course, class, name, number, one-way direction and bridge, ready to be
 * changed (class, lanes, dual …). One carriageway of a real dual road (OSM
 * draws them as separate one-way ways) gets half the dual lanes.
 */
export function roadFromOsm(osmId: number, a: OsmRoadAttributes, line: LngLat[], id = newId('road')): Road {
  const type = roadTypeForOsm(a);
  const props = createRoadProperties(type, a.name ?? '', a.ref ?? '', false);
  const cls = ROAD_CLASS_ORDER.includes(a.class as RoadClass) ? (a.class as RoadClass) : props.roadClass;
  props.roadClass = cls;
  props.colour = mapColour(cls);
  props.curved = false; // follow the real road exactly
  let points = line;
  if (a.oneway === 1 || a.oneway === -1 || a.ramp === 1) {
    props.oneway = true;
    const preset = ROAD_PRESETS[type];
    if (!a.ramp && preset.dual) {
      props.lanes = Math.max(1, preset.dual.lanes / 2);
      props.laneWidth = preset.dual.laneWidth;
      props.shoulderWidth = preset.dual.shoulderWidth / 2;
      props.speedLimit = preset.dual.speedLimit;
    }
    if (a.oneway === -1) points = line.slice().reverse();
  }
  props.width = deriveWidth(props);
  // Fewer points (within half a metre of the real line) keep editing easy.
  const proj = createLocalProjection(points[Math.floor(points.length / 2)]);
  const xy = simplify(points.map(proj.toLocal), 0.5);
  const controlPoints = xy.map(proj.toLngLat);
  let length = 0;
  for (let i = 1; i < xy.length; i++) length += Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]);
  const structures = a.brunnel === 'bridge' || a.brunnel === 'tunnel'
    ? [{ id: newId('span'), kind: a.brunnel as 'bridge' | 'tunnel', from: 0, to: length }]
    : [];
  return { id, controlPoints, properties: props, structures, upgradedFrom: osmId };
}

/**
 * Upgrade a real road: line `lineIndex` of the way becomes a designed road
 * (returned id) and is hidden from the real map; the rest of the way stays real.
 */
export function upgradeOsmLine(
  doc: DesignDocument, way: { osmId: number; attributes: OsmRoadAttributes; lines: LngLat[][] }, lineIndex: number, id = newId('road'),
): { doc: DesignDocument; id: string } {
  const line = way.lines[lineIndex];
  if (!line || line.length < 2) return { doc, id: '' };
  const road = roadFromOsm(way.osmId, way.attributes, line, id);
  const existing = doc.osmEdits.find((e) => e.osmId === way.osmId);
  const remaining = way.lines.filter((_, i) => i !== lineIndex);
  const edit = existing ? { ...existing, remaining } : { ...createOsmEdit(way.osmId, way.attributes, way.lines), remaining };
  const next = upsertOsmEdit({ ...doc, roads: [...doc.roads, road] }, edit);
  return { doc: next, id: road.id };
}
