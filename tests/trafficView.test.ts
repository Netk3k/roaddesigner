import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRAFFIC_VIEW as D, lineOpacity, linesOnly, linesShown, vehicleAlpha, vehiclesShown, zoomHint, type TrafficView,
} from '../src/map/traffic/visibility';

const v = (p: Partial<TrafficView>): TrafficView => ({ ...D, ...p });

describe('traffic visualisation levels', () => {
  it('auto switching: lines when zoomed out, vehicles when zoomed in, cross-fading at the switch zoom', () => {
    expect(lineOpacity(D, 12)).toBe(1);
    expect(vehiclesShown(D, 12)).toBe(false);
    expect(linesOnly(D, 14)).toBe(true);
    expect(lineOpacity(D, 16)).toBeCloseTo(0.5);
    expect(vehicleAlpha(D, 16)).toBeCloseTo(0.5);
    expect(lineOpacity(D, 17)).toBe(0);
    expect(vehicleAlpha(D, 17)).toBe(1);
    expect(linesShown(D, 18)).toBe(false);
  });

  it('the switch zoom moves the hand-over', () => {
    const late = v({ switchZoom: 17.5 });
    expect(vehiclesShown(late, 16.5)).toBe(false);
    expect(lineOpacity(late, 16.5)).toBe(1);
    expect(vehicleAlpha(late, 18)).toBe(1);
  });

  it('faint lines can stay under the vehicles', () => {
    expect(lineOpacity(v({ linesUnderVehicles: true }), 18)).toBeCloseTo(0.35);
  });

  it('without auto switching: density only, vehicles only, or both', () => {
    const dens = v({ autoSwitch: false, show: 'density' });
    expect(lineOpacity(dens, 18)).toBe(1);
    expect(vehiclesShown(dens, 18)).toBe(false);
    const veh = v({ autoSwitch: false, show: 'vehicles' });
    expect(linesShown(veh, 12)).toBe(false);
    expect(vehicleAlpha(veh, 15)).toBe(1);
    expect(vehiclesShown(veh, 13)).toBe(false);
    const both = v({ autoSwitch: false, show: 'both' });
    expect(lineOpacity(both, 12)).toBe(1);
    expect(lineOpacity(both, 17)).toBeCloseTo(0.7);
    expect(vehicleAlpha(both, 16)).toBe(1);
  });

  it('the overlay switch hides the lines in every mode', () => {
    for (const p of [{}, { autoSwitch: false, show: 'density' as const }, { autoSwitch: false, show: 'both' as const }]) {
      for (const z of [10, 14, 16, 18]) expect(linesShown(v({ ...p, overlay: false }), z)).toBe(false);
    }
  });

  it('hints say what to do when nothing (or no vehicles) is on screen', () => {
    expect(zoomHint(D, 14)).toMatch(/Zoom in past 15.5/);
    expect(zoomHint(D, 17)).toBeNull();
    expect(zoomHint(v({ overlay: false }), 12)).toMatch(/Zoom in/);
    expect(zoomHint(v({ overlay: false, autoSwitch: false, show: 'density' }), 12)).toMatch(/overlay on/);
  });
});
