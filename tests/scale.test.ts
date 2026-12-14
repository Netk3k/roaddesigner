import { createPropertyExpression, v8 } from '@maplibre/maplibre-gl-style-spec';
import { describe, expect, it } from 'vitest';
import { pixelsPerMetre } from '../src/core/geometry/projection';
import { osmRoadWidth } from '../src/core/osmRoadClasses';
import { osmWidthMetres } from '../src/map/layers/osmRoads';
import { metricLineWidth } from '../src/map/scale';

/** Evaluate a line-width expression with MapLibre's own expression engine. */
function evalWidth(expr: unknown, zoom: number, properties: Record<string, unknown> = {}): number {
  const spec = (v8 as any).paint_line['line-width'];
  const parsed = (createPropertyExpression as any)(expr, 'line-width', spec);
  if (parsed.result !== 'success') throw new Error(JSON.stringify(parsed.value));
  return parsed.value.evaluate({ zoom } as any, { type: 2, properties, geometry: [] } as any) as number;
}

describe('pixelsPerMetre', () => {
  it('matches the Web Mercator ground resolution', () => {
    // At zoom 0 the 512 px world spans the equator.
    expect(pixelsPerMetre(0, 0)).toBeCloseTo(512 / 40075016.686, 12);
    // Doubles per zoom level and grows with 1/cos(lat).
    expect(pixelsPerMetre(15, 0) / pixelsPerMetre(14, 0)).toBeCloseTo(2, 12);
    expect(pixelsPerMetre(10, 60) / pixelsPerMetre(10, 0)).toBeCloseTo(2, 9);
  });
});

describe('metricLineWidth (true-scale road width)', () => {
  const lat = 51.5;
  it.each([5, 10.37, 14, 15.5, 17.25, 19.9, 22])('renders 10 m at exactly 10 m at zoom %s', (z) => {
    const px = evalWidth(metricLineWidth(10, lat, 0), z);
    expect(px).toBeCloseTo(10 * pixelsPerMetre(z, lat), 6);
  });

  it('never drops below the minimum pixel width when zoomed out', () => {
    for (const z of [0, 2, 4, 6, 8]) expect(evalWidth(metricLineWidth(10, lat, 1.5), z)).toBeGreaterThanOrEqual(1.5 - 1e-9);
  });

  it('adds a fixed screen-space margin exactly (fractional zoom)', () => {
    const z = 16.4;
    expect(evalWidth(metricLineWidth(10, lat, 0, 4), z)).toBeCloseTo(10 * pixelsPerMetre(z, lat) + 4, 6);
  });

  it('reads per-feature widths in metres', () => {
    const z = 18.3;
    const px = evalWidth(metricLineWidth(['get', 'width'], lat, 1), z, { width: 31.5 });
    expect(px).toBeCloseTo(31.5 * pixelsPerMetre(z, lat), 5);
  });
});

describe('OSM road class widths', () => {
  const lat = 53.48;
  const z = 18;
  const ppm = pixelsPerMetre(z, lat);
  const width = (props: Record<string, unknown>) => evalWidth(metricLineWidth(osmWidthMetres, lat, 0.5), z, props) / ppm;

  it('uses per-class real widths', () => {
    expect(width({ class: 'motorway', oneway: 1 })).toBeCloseTo(osmRoadWidth('motorway', { oneway: true }), 6);
    expect(width({ class: 'primary' })).toBeCloseTo(osmRoadWidth('primary'), 6);
    expect(width({ class: 'minor' })).toBeCloseTo(osmRoadWidth('minor'), 6);
    expect(width({ class: 'service' })).toBeCloseTo(osmRoadWidth('service'), 6);
  });

  it('treats ramps as slip roads and one-way ways as single carriageways', () => {
    expect(width({ class: 'motorway', ramp: 1, oneway: 1 })).toBeCloseTo(osmRoadWidth('motorway', { ramp: true }), 6);
    expect(width({ class: 'trunk', oneway: 1 })).toBeLessThan(width({ class: 'trunk', oneway: 0 }));
  });

  it('orders widths by road hierarchy', () => {
    const order = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track'];
    const ws = order.map((c) => width({ class: c, oneway: 1 }));
    for (let i = 1; i < ws.length; i++) expect(ws[i]).toBeLessThanOrEqual(ws[i - 1]);
  });
});
