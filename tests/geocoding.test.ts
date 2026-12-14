import { describe, expect, it } from 'vitest';
import { parseCoordinates } from '../src/services/geocoding';

describe('parseCoordinates', () => {
  it('parses "lat, lon"', () => expect(parseCoordinates('51.5072, -0.1276')).toEqual([-0.1276, 51.5072]));
  it('parses space separated', () => expect(parseCoordinates('40.7128 -74.006')).toEqual([-74.006, 40.7128]));
  it('rejects place names and out-of-range values', () => {
    expect(parseCoordinates('Manchester')).toBeNull();
    expect(parseCoordinates('95, 10')).toBeNull();
  });
});

import fixture from './fixtures/nominatim-gravelly-hill.json';
import { parseNominatimResults, type NominatimItem } from '../src/services/geocoding';

describe('parseNominatimResults (recorded real Nominatim response)', () => {
  const results = parseNominatimResults(fixture as unknown as NominatimItem[]);
  it('maps every result to a labelled target', () => {
    expect(results.length).toBe((fixture as unknown[]).length);
    expect(results[0].label).toBe('Gravelly Hill Interchange');
    expect(results[0].detail).toContain('Birmingham');
  });
  it('converts lat/lon and the [south, north, west, east] bbox correctly', () => {
    const r = results[0];
    expect(r.center[0]).toBeCloseTo(-1.8651, 3);
    expect(r.center[1]).toBeCloseTo(52.5109, 3);
    const [[w, s], [e, n]] = r.bounds!;
    expect(w).toBeLessThan(e);
    expect(s).toBeLessThan(n);
    expect(r.center[0]).toBeGreaterThanOrEqual(w);
    expect(r.center[1]).toBeLessThanOrEqual(n);
  });
});
