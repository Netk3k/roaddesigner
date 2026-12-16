import type { ExpressionSpecification, FilterSpecification, LayerSpecification } from 'maplibre-gl';
import { OSM_VECTOR_SOURCE_ID } from '../../config/mapProviders';
import { MARKING_SPEC } from '../../core/network/laneMarkings';
import { OSM_ROAD_CLASS_WIDTHS } from '../../core/osmRoadClasses';
import { pixelsPerMetre } from '../../core/geometry/projection';

/**
 * Lane markings on real roads, drawn from the map data alone: the tiles carry
 * a road's class and whether it is one-way (a motorway or dual carriageway is
 * one way per carriageway) but not its lanes, so each class gets the typical
 * UK layout the traffic simulation also assumes: three lanes on a motorway
 * carriageway, two on a trunk or primary one, one each way on single roads.
 * Edge lines on main roads, a centre line on two-way ones, lane lines between
 * the lanes of one-way ones; true to scale, like the designed roads' markings.
 */

type Variant = 'two' | 'one' | 'ramp';
type Pos = 'edgeL' | 'edgeR' | 'centre' | 'lane1' | 'lane2';

const MARKED = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'];
const FAST = new Set(['motorway', 'trunk', 'primary']); // over 40 mph, as the simulation's real-road speeds
const LANES_ONE_WAY: Record<string, number> = { motorway: 3, trunk: 2, primary: 2 };
const LANE_W = 3.65;

/** Line positions (m, right of the way's drawing direction) of one class and kind of way. */
export function osmMarkingPositions(cls: string, v: Variant): Partial<Record<Pos, number>> {
  const w = OSM_ROAD_CLASS_WIDTHS[cls];
  if (!w || !MARKED.includes(cls)) return {};
  const ew = edgeWidth(cls);
  if (v === 'two') {
    if (cls === 'motorway') return {};
    const W = w.twoWay;
    const lw = Math.min(LANE_W, W / 2);
    const s = Math.max(0, (W - 2 * lw) / 2);
    return { edgeL: -(W / 2 - s - ew / 2), edgeR: W / 2 - s - ew / 2, centre: 0 };
  }
  const W = v === 'ramp' ? w.ramp : w.oneWay;
  const n = v === 'ramp' ? 1 : LANES_ONE_WAY[cls] ?? 1;
  const lw = Math.min(LANE_W, W / n);
  const extra = Math.max(0, W - n * lw);
  // Motorways (and their slips): hard shoulder on the nearside, a narrow strip offside; else even.
  const off = cls === 'motorway' ? Math.min(0.7, extra) : extra / 2;
  const near = extra - off;
  // Traffic keeps left: the nearside is on the left of the way's direction.
  const out: Partial<Record<Pos, number>> = { edgeL: -W / 2 + near + ew / 2, edgeR: W / 2 - off - ew / 2 };
  if (n >= 2) out.lane1 = -W / 2 + near + lw;
  if (n >= 3) out.lane2 = -W / 2 + near + 2 * lw;
  return out;
}

const edgeWidth = (cls: string) => (cls === 'motorway' ? MARKING_SPEC.edge.motorway.width : FAST.has(cls) ? MARKING_SPEC.edge.fast.width : MARKING_SPEC.edge.slow.width);

const isRamp: ExpressionSpecification = ['==', ['coalesce', ['get', 'ramp'], 0], 1];
const isOneWay: ExpressionSpecification = ['!=', ['coalesce', ['get', 'oneway'], 0], 0];

/** Stands for "no line here" (style expressions cannot mix null with numbers). */
const NONE = -999;

/** Per class and kind of way: a value, or NONE where the line is not drawn. */
function byWay(pick: (cls: string, v: Variant) => number | null): ExpressionSpecification {
  const arms: (string | ExpressionSpecification)[] = [];
  const v = (x: number | null) => x ?? NONE;
  for (const cls of MARKED) {
    arms.push(cls, ['case', isRamp, v(pick(cls, 'ramp')), isOneWay, v(pick(cls, 'one')), v(pick(cls, 'two'))] as unknown as ExpressionSpecification);
  }
  return ['match', ['get', 'class'], ...arms, NONE] as unknown as ExpressionSpecification;
}

interface LineDef { pos: Pos; dash?: number[]; width: (cls: string) => number; classes?: (cls: string) => boolean }
const lane = MARKING_SPEC.lane.fast, centreFast = MARKING_SPEC.centre.fast, centreSlow = MARKING_SPEC.centre.slow;
const LINES: Record<string, LineDef> = {
  'edge-left': { pos: 'edgeL', width: edgeWidth },
  'edge-right': { pos: 'edgeR', width: edgeWidth },
  // (Dashes are in line widths: one layer per width keeps them true to scale.)
  'centre-fast': { pos: 'centre', dash: [centreFast.mark / centreFast.width, centreFast.gap / centreFast.width], width: () => centreFast.width, classes: (c) => FAST.has(c) },
  'centre-slow': { pos: 'centre', dash: [centreSlow.mark / centreSlow.width, centreSlow.gap / centreSlow.width], width: () => centreSlow.width, classes: (c) => !FAST.has(c) },
  'lane-1': { pos: 'lane1', dash: [lane.mark / lane.width, lane.gap / lane.width], width: () => lane.width },
  'lane-2': { pos: 'lane2', dash: [lane.mark / lane.width, lane.gap / lane.width], width: () => lane.width },
};

export type OsmMarkingLevel = 'ground' | 'bridge';
export const osmMarkingLayerId = (level: OsmMarkingLevel, line: string) => `osm-${level}-marking-${line}`;
export const OSM_MARKING_LAYERS = (['ground', 'bridge'] as const).flatMap((l) => Object.keys(LINES).map((k) => osmMarkingLayerId(l, k)));

const at = (d: LineDef) => (cls: string, v: Variant) => (d.classes && !d.classes(cls) ? null : osmMarkingPositions(cls, v)[d.pos] ?? null);

/** Filters of the marking layers (without hidden ways), keyed by layer id. */
export function osmMarkingFilters(levelFilter: (level: OsmMarkingLevel) => FilterSpecification): Record<string, FilterSpecification> {
  const out: Record<string, FilterSpecification> = {};
  for (const level of ['ground', 'bridge'] as const) {
    for (const [k, d] of Object.entries(LINES)) {
      out[osmMarkingLayerId(level, k)] = ['all', levelFilter(level), ['!=', byWay(at(d)), NONE]] as FilterSpecification;
    }
  }
  return out;
}

export const OSM_MARKING_MIN_ZOOM = 16.5;

/**
 * Metres to pixels at every zoom, in two stops: exponential-2 interpolation
 * between them is exact (no minimum width needed: the lines only show close
 * in), and keeps these per-feature expressions cheap for the many real roads.
 */
const metric = (metres: ExpressionSpecification, latitude: number): ExpressionSpecification =>
  ['interpolate', ['exponential', 2], ['zoom'], 0, ['*', metres, pixelsPerMetre(0, latitude)], 24, ['*', metres, pixelsPerMetre(24, latitude)]];

export function osmMarkingLayers(level: OsmMarkingLevel, latitude: number, filters: Record<string, FilterSpecification>): LayerSpecification[] {
  return Object.entries(LINES).map(([k, d]) => {
    const id = osmMarkingLayerId(level, k);
    // A way drawn against its traffic (oneway -1) has its sides swapped.
    const metres: ExpressionSpecification = ['*', byWay(at(d)), ['case', ['==', ['coalesce', ['get', 'oneway'], 0], -1], -1, 1]];
    const width = byWay((cls) => d.width(cls));
    return {
      id, type: 'line', source: OSM_VECTOR_SOURCE_ID, 'source-layer': 'transportation', minzoom: OSM_MARKING_MIN_ZOOM,
      filter: filters[id],
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': '#ffffff',
        'line-opacity': ['interpolate', ['linear'], ['zoom'], OSM_MARKING_MIN_ZOOM, 0, 17.3, 0.9],
        'line-width': metric(width, latitude),
        'line-offset': metric(metres, latitude),
        ...(d.dash ? { 'line-dasharray': d.dash } : {}),
      },
    } satisfies LayerSpecification;
  });
}

/** Re-scale after the map latitude changes. */
export function osmMarkingScale(latitude: number): Record<string, { width: ExpressionSpecification; offset: ExpressionSpecification }> {
  const out: Record<string, { width: ExpressionSpecification; offset: ExpressionSpecification }> = {};
  for (const level of ['ground', 'bridge'] as const) {
    for (const [k, d] of Object.entries(LINES)) {
      const metres: ExpressionSpecification = ['*', byWay(at(d)), ['case', ['==', ['coalesce', ['get', 'oneway'], 0], -1], -1, 1]];
      out[osmMarkingLayerId(level, k)] = { width: metric(byWay((cls) => d.width(cls)), latitude), offset: metric(metres, latitude) };
    }
  }
  return out;
}
